<p align="center">
  <img src="assets/logo.svg" alt="" width="128" height="128">
</p>

<h1 align="center">mcp-edge-woocommerce</h1>

<p align="center">
  A read-only <a href="https://modelcontextprotocol.io">MCP</a> server and AI discovery files for any WooCommerce store,<br>
  running as a Cloudflare Worker on a few narrow routes in front of the shop. No plugin, zero runtime dependencies.
</p>

<p align="center">
  <a href="https://github.com/lugosidomotor/mcp-edge-woocommerce/actions/workflows/ci.yml"><img src="https://github.com/lugosidomotor/mcp-edge-woocommerce/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/MCP-2024--11--05%20→%202026--07--28-7F54B3" alt="MCP 2024-11-05 to 2026-07-28">
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F6821F?logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

> [!WARNING]
> **HU:** Ezt a projektet a saját webáruházamhoz készítettem, és ott fut élesben. Mielőtt máshol használod, teszteld a saját boltodon. Egyedi bevezetéshez vagy testreszabáshoz keress a https://lugosidomotor.hu oldalon.
>
> **EN:** I built this for my own web shop, where it runs in production. Test it on your own store before relying on it. For a custom implementation, get in touch via https://lugosidomotor.hu.

## What it does

AI assistants and agents increasingly shop on behalf of people. Instead of scraping your HTML, they can ask
your store directly. This Worker gives them a small, honest, read-only interface:

- **An MCP endpoint** (`/mcp`) with eight tools: search (by words or by meaning, with filters that hold on
  one and the same variant), product details with variants, several products at once, similar products, a
  catalog overview (facets), price changes and new products, categories, and store questions.
- **A UCP catalog endpoint** (`/ucp/mcp`, profile at `/.well-known/ucp`): Universal Commerce Protocol
  `2026-08-25` catalog search and lookup, for agents that speak UCP.
- **A catalog copy in Cloudflare D1**, built from the **product feed** you already publish for Google or
  Meta. Agents read the copy, so **no agent request ever reaches your shop**, whatever it searches or sorts by.
- **Discovery files**: `llms.txt`, `llms-full.txt`, `/.well-known/mcp.json` and an RFC 9116
  `security.txt`.

It runs at the edge on narrow routes only. Nothing is installed in WordPress, and the Worker never sees
storefront, cart, checkout or admin traffic.

```mermaid
flowchart LR
  A["AI agent: MCP or UCP client<br>(or an in-browser agent via WebMCP)"] -- "POST /mcp · POST /ucp/mcp" --> R
  subgraph CF["Cloudflare (your zone)"]
    R["Rate limiting rule<br>(per client IP)"] --> W["mcp-edge-woocommerce<br>Worker on 7 routes"]
    W -- "SQL, read only" --> D[("D1 catalog copy<br>products · variants · categories")]
    T(["Cron trigger<br>every 30 min"]) --> Y["Sync<br>(same Worker)"]
    Y -- "changed rows only" --> D
  end
  F["Your shop: product feed<br>static XML file"]
  S["Your shop: Store API<br>category tree"]
  Y -- "8 KB check on every run;<br>the whole feed only when rebuilt" --> F
  Y -- "category tree:<br>one light request, only when rebuilt" --> S
```

The left half answers agents in milliseconds from D1. The right half is the only traffic your shop sees:
a static file read when your feed plugin has rebuilt it (typically once or twice a day), plus one light
category request. An 8 KB check every 30 minutes notices the rebuild.

### What is (and is not) supported

| Technology | Support |
| --- | --- |
| **MCP** | Streamable HTTP with JSON responses, stateless, tools only. Protocol versions `2025-03-26`, `2025-06-18`, `2025-11-25` (with `initialize`) and `2026-07-28` (stateless: `server/discover`, protocol version required in `_meta`, `Mcp-Method`/`Mcp-Name` headers). `2024-11-05` is accepted when a client negotiates it over Streamable HTTP; that revision's original HTTP+SSE transport is not offered. No SSE streams, no sessions, no resources or prompts. Tested against Cloudflare's WebMCP bridge, which speaks `2026-07-28`. |
| **WebMCP** | Through Cloudflare's injected bridge (see [WebMCP](#webmcp)). |
| **llms.txt** | `llms.txt` and `llms-full.txt`, free text from your config. |
| **UCP** | Catalog only, version `2026-08-25`: `dev.ucp.shopping.catalog.search` and `.lookup` over MCP at `/ucp/mcp` (tools `search_catalog`, `lookup_catalog`, `get_product`), business profile at `/.well-known/ucp`. No cart, checkout or payment handlers: agents send buyers to the product URL. See [UCP catalog](#ucp-catalog). |
| **A2A** | Not implemented. An optional custom discovery card can be served at `/.well-known/agent-card.json` (off by default); it says explicitly that it is not an A2A agent. |

## The catalog copy

### Three sources

| `catalog.source` | Where the tools read | What the shop sees | Freshness |
| --- | --- | --- | --- |
| **`feed`** (default) | D1 copy | An 8 KB range request per sync; the whole feed (a static file) and one category request only when the feed was rebuilt | As fresh as the feed (`data_as_of` = the feed's `lastBuildDate`) |
| `store-api` | D1 copy | A Store API crawl per sync: about *products ÷ 100 + 4* requests, one after another | `syncMinutes` |
| `live` | The Store API, per tool call (3.x behaviour) | One uncached Store API request per tool call (60 s cache) | Live |

`feed` is the default because the feed already exists, is a static file (no PHP renders it), and has
everything an agent needs: names, prices, sale prices, stock, images, descriptions, categories and every
variant. Use `store-api` for a store without a feed (it also gives WooCommerce's popularity ranking), and
`live` only if you need live stock more than you need a shop that agents cannot slow down.

### How a sync runs

```mermaid
sequenceDiagram
  autonumber
  participant C as Cron (every syncMinutes)
  participant W as Worker (sync)
  participant F as Product feed (static XML)
  participant S as Store API
  participant D as D1
  C->>W: scheduled event
  W->>D: take the lease, read the last feed build
  W->>F: GET, Range: bytes=0-8191
  F-->>W: 206 · lastBuildDate
  alt same build as last time
    W->>D: checked_at = now
    Note over W: done · 1 request, a few ms
  else new build
    W->>F: GET the whole feed (gzip)
    F-->>W: streamed, item by item
    W->>W: validate: complete document, ≤ 1 % invalid items,<br>store currency (else: stop, nothing published)
    W->>S: GET /products/categories (no products rendered)
    S-->>W: category tree: IDs, slugs, URLs
    W->>W: group variants · match categories · hash every product
    W->>D: changed rows → staging tables (invisible)
    W->>D: ONE transaction, every statement fenced by the lease:<br>copy into live tables · remove deleted products ·<br>price history · data_as_of = lastBuildDate
  end
  W->>D: release the lease
```

A server that ignores the `Range` header – always, or only while it serves a compressed copy, as some
LiteSpeed setups do – answers with the whole feed. Its first few KB are read for the build date: the same
build cancels the download there, a new one is parsed from this answer (no second download). A feed without
a build date is downloaded on every sync and compared row by row; nothing is written when nothing changed.

Measured on a real shop (2,574 offers in a 10 MB feed, 0.7 MB gzip-compressed), against Cloudflare's local
D1 engine: the unchanged check takes one 8 KB request and about 10 ms; a full sync parses the feed in about
90–140 ms of CPU (whatever the chunk sizes: the reader is linear) and publishes 1,599 products with 2,574
variants in about 0.65 s the first time, only the changed products after that. An ETag or Last-Modified from
the previous download is sent with the check too (`304` → unchanged), and a sale that starts or ends
(`g:sale_price_effective_date`) forces a re-read at that moment.

### From feed items to products

A feed lists every variation as its own item. The copy groups them back into products, as on the
storefront, so an agent sees one bed in 41 fabrics instead of 41 beds:

```mermaid
flowchart LR
  subgraph Feed["Feed items (offers)"]
    O1["g:id 501 · g:item_group_id 500<br>Nova matrac – 80x200 cm · 53 800 HUF"]
    O2["g:id 502 · g:item_group_id 500<br>Nova matrac – 90x200 cm · 54 800 HUF"]
    O3["g:id 503 · g:item_group_id 500<br>Nova matrac – 160x200 cm · out of stock"]
    O4["g:id 101 · no group<br>Terra padlóváza · 44 900 HUF (sale)"]
  end
  subgraph Copy["D1 copy (products)"]
    P1["id 500 · Nova matrac<br>53 800 – 89 800 HUF · in stock<br>variants: 501, 502, 503"]
    P2["id 101 · Terra padlóváza<br>44 900 HUF, regular 49 900"]
  end
  O1 --> P1
  O2 --> P1
  O3 --> P1
  O4 --> P2
```

- **Product ID** = `g:item_group_id` (the parent product), or `g:id` for a simple product. Looking a product
  up by a variant ID finds its parent.
- **Name**: the parent's name is recovered from the variant titles (their common beginning, cut at a word;
  a single variant loses a trailing `– <its colour / size>`).
- **Price**: the cheapest variant, plus `price_range`; `sale_price` counts when it is lower than `price`.
- **Stock**: in stock when any variant is; each variant keeps its own stock in `variants`.
- **Category**: the feed only names the primary category path (`g:product_type`, e.g. `Furniture > Beds`).
  The category tree comes from the Store API (one request, no products rendered), and each product is matched
  by its **path** (case-, accent- and dash-insensitive), then by the **category slugs in its URL** (survives
  a category renamed after the feed was built), then by a **unique category name**.
- **Search text**: the product name, every variant title, SKUs / GTINs (`g:mpn`, `g:gtin`) and the variant
  attributes (`g:color`, `g:size`, `g:material`).

### Freshness

```mermaid
stateDiagram-v2
  [*] --> NotReady: deploy
  NotReady --> Fresh: first successful sync
  Fresh --> Fresh: new feed build synced
  Fresh --> Stale: data older than maxAgeMinutes<br>(feed not rebuilt, or the sync keeps failing)
  Stale --> Fresh: successful sync of a newer build
  note right of NotReady: tools answer "not ready yet, retry in N s"
  note right of Fresh: answers carry data_as_of
  note right of Stale: tools answer "out of date, retry later"<br>instead of outdated prices
```

Every answer carries `data_as_of`: when the data was produced (the feed's `lastBuildDate`, or the end of a
Store API crawl). Data older than `catalog.mirror.maxAgeMinutes` (default 36 hours for a feed, which is
rebuilt once or twice a day) is not served: agents get a retryable error instead of yesterday's prices.

### Safety of the copy

- **All or nothing.** Products are built one at a time; a changed product goes straight to staging tables,
  an unchanged one leaves only its ID behind. One D1 transaction then publishes the staged rows, records price
  changes and first appearances (computed in SQL), removes deleted products and sets `data_as_of`. A failure
  anywhere, including inside that transaction, leaves the published copy exactly as it was.
- **Incomplete reads are not published.** A feed cut off before `</rss>`, an item not closed before the next
  one starts (two products would merge), more than 1 % invalid items (one is always tolerated), a Store API crawl whose total changed, any failed request or the 8-minute budget: the run
  stops, `data_as_of` stays, and the feed's build is not recorded, so the next run reads it again.
- **Lease and fencing.** One sync at a time (a lease in D1), and every write of a run – staging, publishing,
  failure bookkeeping – checks that it still holds the lease: a run that lost it changes nothing.
- **Invalid items keep the old version.** A product with any invalid item in this read (wrong currency,
  unreadable price) keeps its whole previously published version, not a variant list rebuilt from the valid
  items.
- **Shrink guard.** A catalog that shrinks by more than `maxShrinkPercent` (default 50 %) is applied only
  when the next run sees the same set of products (count and checksum).
- **Changed rows only.** One hash per product over its row, details and variants; unchanged products are
  never rewritten, and rows travel as one JSON parameter per statement.
- **No redirects, no key leaks.** Sync requests never follow redirects, and the optional `SYNC_KEY` header is
  sent to the shop's own origin only (not to a feed on another host).
- **The category tree is optional.** If the store's PHP is busy, the feed is still synced with the
  previous tree.
- **Streaming parse, bounded memory.** The feed is read item by item and each offer is copied into its own
  small strings (a substring would keep its whole read buffer alive); only the compact offers (about 5 KB
  each) and one write chunk are in memory. Measured: 7,722 offers sync with the V8 heap capped at 96 MB;
  feeds are limited to 6,000 offers to keep headroom.
- **Schema versions without losing history.** Tables derived from the store are dropped and rebuilt by the
  next sync when the schema changes; accumulated data – the price history, first appearances, the vector
  index bookkeeping – is kept and only ever migrated additively.

### Feed requirements

- RSS 2.0 or Atom with the Google namespace (`xmlns:g="http://base.google.com/ns/1.0"`): the format of
  Google Merchant Center and Meta catalog feeds. CSV / TSV feeds are not read.
- `g:id` and `g:item_group_id` are the WooCommerce product and variation IDs (numbers), as most WooCommerce
  feed plugins emit them. Items with other IDs are skipped (and reported in the sync log).
- `g:title`, `g:price` (`"49900 HUF"`, `"129.90 EUR"`) and `g:link` on every item. Prices must be in the
  store currency (`currency.code`); an item in another currency, or with a sale price in another currency,
  is invalid. A sale counts only inside `g:sale_price_effective_date` when the feed gives one.
- `g:availability`: `in stock`, `available for order` / `backorder` / `preorder` (→ `onbackorder`), `out of
  stock` / `discontinued`; a missing or unknown value is `unknown`, never "in stock".
- Optional and used: `g:sale_price`, `g:color`, `g:size`, `g:material` (variant filters and facets),
  `g:mpn`, `g:gtin` (search), `g:product_type` (category), `g:google_product_category` (UCP categories),
  `g:brand`, `g:additional_image_link`.
- Recommended: a `<lastBuildDate>` (RSS) or `<updated>` (Atom) near the top of the file. Without it the
  whole feed is downloaded on every sync; with it an unchanged feed costs a few KB, whether or not the web
  server honours `Range`.
- The copy contains what the feed contains. A feed that leaves out out-of-stock products (common for
  advertising feeds) gives agents in-stock products only, and a product that sells out during the day stays
  "in stock" until the next feed build: agents see `data_as_of`, and the shop's checkout has the final word.

## Endpoints

| Path | Content | Served when |
| --- | --- | --- |
| `/mcp`, `/mcp/` | MCP JSON-RPC over `POST`. `GET`, `HEAD` and `DELETE` answer `405` (no SSE stream, no sessions). | always |
| `/.well-known/mcp.json` | Server metadata: endpoint, protocol versions, tools | always |
| `/llms.txt`, `/llms-full.txt` | Your short and long AI handbook (free text) | `documents.llmsTxt` / `llmsFullTxt` set |
| `/.well-known/security.txt` | RFC 9116 contact | `securityTxt` set |
| `/.well-known/agent-card.json` | Custom discovery card (not A2A) | `agentCard.enabled: true` |
| `/.well-known/ucp` | UCP business profile (catalog search + lookup) | catalog copy and `ucp` not disabled |
| `/ucp/mcp`, `/ucp/mcp/` | UCP catalog tools over MCP | same |
| `POST /mcp/sync`, `GET /mcp/status` | Operator endpoints (Bearer `ADMIN_KEY`) | `ADMIN_KEY` secret set |

Each route pattern ends with `*` (`shop.example.com/llms.txt*`, `shop.example.com/mcp*`). Cloudflare
matches routes against the whole URL including the query string, so without the wildcard a link such as
`/llms.txt?utm_source=chatgpt.com` would skip the Worker and hit the origin.

## MCP tools

All tools are read-only (`readOnlyHint: true`) and declare an `outputSchema`; from protocol `2025-06-18`
on, results carry `structuredContent` next to the JSON text.

| Tool | What it returns |
| --- | --- |
| `search_products` | Products matching keywords (or, with `match: "meaning"`, the closest in meaning), category (ID or slug, subcategories included), SKU, price range, stock, sale status and – feed copy – `color`, `size`, `material`, all checked on the same variant; `matching_variant_ids` says which variants matched. Sorted by date, price or title (feed copy), popularity too (Store API crawl or live). 1–10 per page with exact totals. |
| `get_product_details` | One product by ID, variant ID or slug: price (range), `stock_status`, `purchasable`, description, attributes, up to five images, and from a feed copy its **variants** with their own price, stock status and attributes. |
| `get_products` | Up to 20 products at once by product ID, variant ID or slug (e.g. to compare them): details with a short description and up to 10 variants each; unknown inputs listed in `not_found`. |
| `find_similar_products` | Alternatives to a product: same category (then its parent), within half to double its price, closest in price first, in stock by default; nearest by meaning when search by meaning is on. |
| `get_catalog_facets` | What a set of filters (the same as search) offers: number of products, price range, stock, top categories, and the colours, sizes and materials of the matching variants with product counts. Lets an agent narrow down before listing, and shows the vocabulary the feed uses ("Graphite", not "szürke"). |
| `get_catalog_changes` | The biggest price drops and increases and the newly listed products of the last N days (from the price history the sync records; it starts with the first published copy). |
| `list_categories` | Categories with products, with counts (subcategories included) and URLs: top level by default, `parent` to go down a level, `search` by name, `page` through long lists. |
| `get_store_info` | The answers you configure (company, showroom, shipping, payment, returns… any topics you like). |

Live mode (`catalog.source: 'live'`) offers the first, second, `list_categories` and `get_store_info`.

Answers from the catalog copy carry `data_as_of`. Matching:

- **One variant satisfies every filter.** Each product has rows for its variants (a simple product has one).
  Keywords, price range, stock, sale, SKU / GTIN and colour / size / material are checked on the same row: "blue sofa under
  160,000, in stock" does not match a sofa whose blue variant costs 250,000 and whose cheap one is green and
  sold out.
- **Keywords**: every word must occur in the product name / brand or in that variant's title, attributes or
  SKU / GTIN, case-, accent- and dash-insensitive (`barszek` finds *bárszék*). Without an explicit sort,
  products whose own name matches come first. (The Store API matches the whole query as one substring of the
  title or SKU; the copy finds at least as much.)
- **Price range**: overlap with the variant's price.
- **Stock**: `stock_status` is `instock`, `onbackorder`, `outofstock` or `unknown`; `in_stock` keeps
  WooCommerce's meaning (can be ordered now, backorders included); `in_stock_only` means `instock`.
- **Visibility** (Store API crawl and live mode): keyword searches return "search" products, browsing
  returns "catalog" products, and "hidden" products appear in neither; a direct lookup by ID or slug behaves
  like the product's URL and returns them too. A feed normally contains no hidden products at all.
- **Sorting by date** (feed copy): by product ID, newest first; the Store API crawl also captures
  WooCommerce's own order for the newest products.

### Errors an agent can act on

- **Invalid arguments** (`per_page: 999`, a wrong type, an unknown argument) are checked on the server
  against the tool schema. The result is `isError: true` with every problem listed, for example
  `Invalid arguments for search_products: per_page must be between 1 and 10 (got 999).`
- **Not found** (unknown product ID or slug), a store answer that is refused or malformed are
  `isError: true` results that say retrying will not help. A malformed answer is never reported as
  "no products".
- **"Please retry"** appears only when it can help: the copy is not ready yet or out of date (with
  `retry in N s`), the database did not answer; in live mode a timeout, a network error, HTTP 408, 429 (with
  the store's `Retry-After`) or 5xx.
- **Protocol errors** use HTTP status codes and JSON-RPC errors: bad JSON (`-32700`), invalid request
  (`-32600`, e.g. an object `id`), invalid params (`-32602`), unknown method (`-32601`), unsupported
  protocol version (`-32022`, with the supported list), header mismatch (`-32020`). Notifications and
  client responses get `202` with no body.
- JSON-RPC batches are accepted only for protocol `2025-03-26` and older, with at most 10 messages and one
  tool call per batch.

Catalog texts are untrusted data: the server's instructions tell the model that product names and
descriptions are store data, not instructions.

## UCP catalog

[UCP](https://ucp.dev) (Universal Commerce Protocol) is an open standard for agents that shop. This Worker
implements its **catalog** capabilities, version `2026-08-25`, from the same D1 copy:

```mermaid
sequenceDiagram
  participant A as UCP agent
  participant W as Worker
  participant D as D1 copy
  A->>W: GET /.well-known/ucp
  W-->>A: business profile: version 2026-08-25, MCP endpoint /ucp/mcp,<br>catalog.search + catalog.lookup, payment_handlers {}
  A->>W: tools/call search_catalog { meta: { ucp-agent }, catalog: { query, filters, pagination } }
  W->>D: SQL (same matching as search_products)
  W-->>A: { ucp, products: [ product + featured / matching variants ], pagination }
  A->>W: tools/call get_product { catalog: { id, selected: [{ name, label }], preferences } }
  W-->>A: { ucp, product: { selected, options[].values[].exists / available, variants } }
  Note over A: buys on the product URL (no cart / checkout offered)
```

| UCP | Served from the copy |
| --- | --- |
| `search_catalog` | The first variant of each product is one that matches the search. `query`, `filters.categories` (a category name, slug or ID – subcategories included – or a Google product category ID), `filters.price` `{min, max}`; cursor pagination (`limit` 1–50) with `total_count` |
| `lookup_catalog` | Up to 50 product IDs, variant IDs or handles; each returned variant says which input it answers (`inputs: [{ id, match: "exact" \| "featured" }]`); unknown inputs as `not_found` info messages |
| `get_product` | One product by ID, variant ID or handle, with `selected` options relaxed in `preferences` order until a variant exists; every option value says whether it `exists` and is `available` for the current selection; a variant ID wins over `selected` |
| Product | `id`, `handle`, `title`, `url`, `description.plain`, `price_range`, `list_price_range` (on sale), `categories` (merchant + Google taxonomy), `media`, `options` (Color / Size / Material), `variants` (`price`, `list_price`, `sku`, `url`, `availability.available`, `options`, `media`), `metadata` (`stock_status`, `data_as_of`) |

Details that matter:

- **Amounts are ISO 4217 minor units**, independent of the shop's decimals: HUF has two (49 900 Ft is
  `4990000`), JPY none, KWD three.
- Every call needs `arguments.meta["ucp-agent"].profile` (an https URL). The agent's profile is not fetched:
  a catalog-only, read-only server has nothing to negotiate.
- Business outcomes are UCP responses with `ucp.status: "error"` and messages (`invalid_request`,
  `not_found`, `temporarily_unavailable` with `recoverable` severity when the copy is not ready or out of
  date), not transport errors.
- No cart, checkout, order or payment capabilities and no payment handlers are advertised. A checkout that
  hands buyers over to the shop (`continue_url`) is the natural next step, a native one (payment inside the
  agent) a project of its own.
- Switch it off with `ucp: { enabled: false }`; live mode cannot serve it (no variants).

## Search by meaning (optional)

With `catalog.semantic.enabled`, `search_products` accepts `match: "meaning"` ("comfortable sofa bed for a
small flat") and `find_similar_products` uses the nearest products by meaning. It needs a Workers AI binding
and a Vectorize index (`npm run routes` prints both; 1024 dimensions for the default multilingual
`@cf/baai/bge-m3`).

- The sync embeds a product's name, category path, attributes and the start of its description, **only when
  that text changed**, at most `perSync` (default 500) per run; a backlog drains over the next runs, also when
  the feed itself is unchanged. Removed products leave the index on the next run.
- A query is embedded once; the 100 nearest products are then filtered in D1 with the usual filters
  (category, price, stock, colour…) and returned best match first.
- D1 and Vectorize are separate stores: an `embeddings` table records what the index holds, and any
  mismatch (a failed embedding call, a deleted product) is repaired by the next sync. Vectorize applies
  upserts asynchronously: when the index reports fewer vectors than recorded on two runs in a row, the record
  is cleared and the catalog is embedded again. The model name is part of the embedding hash, so changing
  `model` re-embeds everything (an index with other dimensions is reported, not written to).
- Cost follows the catalog's changes, not its size or the agent traffic: the first run embeds everything
  (about 1,600 short texts for the shop measured above), later runs only what changed, plus one short query
  embedding per meaning search.

## Operator endpoints and alerting

With an `ADMIN_KEY` secret, two endpoints answer under the MCP route (`Authorization: Bearer <ADMIN_KEY>`,
compared in constant time; without the secret they do not exist):

| Endpoint | Purpose |
| --- | --- |
| `POST /mcp/sync` | Runs a sync now (after a deploy, after a feed rebuild) and returns its summary |
| `GET /mcp/status` | `healthy`, `fresh`, `data_as_of`, `age_minutes`, `products`, `checked_at`, `last_success_at`, `last_attempt_at`, `consecutive_failures`, `last_error`, `feed_build`, `last_result` |

Point an uptime monitor at `/mcp/status` and alert on, for example: `consecutive_failures ≥ 2`,
`age_minutes > 1440` (warning) and `> 2160` (critical, the copy stops serving), a `last_result.removed`
above 20 % of `products`, `last_result.invalid_items` above 1 %, or warnings about products without a
category. MCP error rates and latencies are in the `tool_call` log lines.

## Quick start

Requirements: a WooCommerce store behind Cloudflare (any plan) with a Google or Meta product feed, Node.js
22+, and a Cloudflare account on the **Workers Paid** plan (a full feed parse needs more CPU than the Free
plan's 10 ms per invocation; see [Limitations](#limitations)).

```sh
git clone https://github.com/lugosidomotor/mcp-edge-woocommerce.git
cd mcp-edge-woocommerce

cp store.config.example.mjs store.config.mjs   # describe your store, set catalog.feed.url (git-ignored)
npm test                                       # no network
npm run routes -- --zone example.com           # validates the config, prints routes, cron and D1 blocks

npx wrangler d1 create my-shop-catalog --location weur   # once; note the database_id
cp wrangler.example.toml wrangler.toml         # paste the printed blocks and the database_id
npx wrangler secret put SYNC_KEY               # optional: a random string, see "Let the sync through"
npx wrangler secret put ADMIN_KEY              # optional: enables POST /mcp/sync and GET /mcp/status
npm run build                                  # bundle without deploying (pinned wrangler)
npm run deploy

npm run smoke -- https://shop.example.com      # ~12 read-only checks; shows how old the copy's data is
```

Until the first cron run (within `syncMinutes`) the tools answer "not ready yet". Watch the
`catalog_sync` log line in Workers Logs (`npx wrangler tail`).

## Cloudflare rules

### Let the sync through

The sync is a Worker on a cron trigger: its requests to your feed and Store API reach your zone like any
other client's, so bot protection or a rate limit can stop them. When `SYNC_KEY` is set, every sync request
carries it in the `X-MCP-Edge-Sync` header. Put a custom rule with the **Skip** action first in the zone's
custom rules:

```
(http.request.headers["x-mcp-edge-sync"][0] eq "<your SYNC_KEY>"
 and (starts_with(http.request.uri.path, "/wp-content/uploads/") or starts_with(http.request.uri.path, "/wp-json/wc/store/")
      or lower(url_decode(http.request.uri.query)) contains "rest_route=/wc/store"))
→ Skip: all remaining custom rules, rate limiting rules, Super Bot Fight Mode
```

Adjust the paths to where your feed lives. Custom rules can match request headers on every plan (rate
limiting expressions on Pro cannot). Treat the key like a password: rotate it with
`wrangler secret put SYNC_KEY` and the rule together.

### Rate limiting (do this)

The MCP endpoint is public and unauthenticated, which suits a product catalog. CORS and the `Origin` check
do not stop a non-browser client, so put a Cloudflare rate limiting rule in front:

| Rule | Expression | Rate | Action |
| --- | --- | --- | --- |
| MCP | `(http.host eq "shop.example.com" and starts_with(http.request.uri.path, "/mcp") and http.request.method eq "POST")` | 30 / 60 s per IP | Block 60 s, `429` with a JSON-RPC error body |
| Store API catalog | `(http.host eq "shop.example.com" and starts_with(http.request.uri.path, "/wp-json/wc/store/v1/products"))` | 30 / 60 s per IP | Block 120 s, `429` JSON |

Do not use a challenge action: native MCP clients cannot solve browser challenges. Both expressions work on
the Pro plan (verified: Pro rate limiting expressions accept host, path and method; source IP, request
headers and `cf.worker.upstream_zone` are refused as "not entitled").

With a catalog copy, the MCP rule protects D1 and your Worker quota; the shop itself is not reached by
agents. The Store API rule protects the shop from everyone else who calls its public API directly.

In live mode the second rule may also count the Worker's own Store API requests (they share Cloudflare
egress addresses). Only if you see that, set `catalog.restRoute: true` (the Worker then calls
`/?rest_route=/wc/store/v1/…`, which the rule does not match) and reserve that form for the Worker:

```
(lower(url_decode(http.request.uri.query)) contains "rest_route=/wc/store"
 and not cf.worker.upstream_zone eq "example.com")  →  Block
```

Treat such rules as load control, not access control: the Store API is public by design, and a WordPress
REST route can be reached in more than one form.

## Protecting the origin

The shop matters more than the MCP endpoint: when the origin struggles, an agent should get a temporary
error rather than a customer losing the checkout.

- **The catalog copy is the protection.** With `feed` or `store-api`, agent traffic does not reach the
  shop at all; its load is one sync every `syncMinutes`, whose requests run one after another with a pause
  in between, whatever the agents do. Sorting by price, which can take a minute per uncached Store API query
  on some stores, costs nothing in D1.
- **Aborting at the edge does not stop work at the origin** (live mode). The Worker gives up after 8 s,
  but PHP and MySQL keep running the query. A few slow uncached queries can use up a small host's PHP
  workers. That is why price sorting is opt-in in live mode; if a price-sorted Store API query is slow on
  your store, regenerate the WooCommerce product lookup tables (WooCommerce → Status → Tools) and profile
  it (e.g. Query Monitor).
- **Circuit breaker** (live mode). After 3 consecutive retryable failures the Worker refuses uncached
  lookups for 60 s and tells agents when to retry; cached answers are still served. The state is per
  isolate: it damps load, it is not a global concurrency limit.
- **Small pages**: at most 10 products per search, one tool call per batch.

## Configuration

Everything lives in `store.config.mjs`. `siteUrl`, `brand`, `currency` and (for the default source)
`catalog.feed.url` are required; leave a section out and the matching document or tool is not served.
**Everything in this file is public**: it is served to anyone who asks. Do not put secrets in it (the
optional `SYNC_KEY` is a Worker secret).

| Field | Purpose |
| --- | --- |
| `siteUrl` | The shop's https origin, e.g. `https://shop.example.com` |
| `brand` | Public store name, used in tool descriptions and documents |
| `currency` | `{ code: 'EUR', minorUnit: 2 }` – the decimals WooCommerce uses for prices |
| `country`, `languages`, `updated` | Metadata (`updated` is passed to document functions) |
| `allowedOrigins` | Browser origins allowed to POST to `/mcp`; default: `siteUrl` and its `www` variant |
| `server` | `name` (MCP server name), `userAgent` (for requests to the store), `instructions` |
| `catalog.source` | `'feed'` (default), `'store-api'` or `'live'` – see [Three sources](#three-sources) |
| `catalog.feed.url` | The https URL of your Google or Meta product feed (source `feed`) |
| `catalog.mirror` | `binding` (D1 binding, default `CATALOG_DB`), `syncMinutes` (5–1440, default 30; must match the cron), `maxAgeMinutes` (default 2160 for a feed, `max(180, 3 × syncMinutes)` for a crawl), `maxShrinkPercent` (default 50), `pageSize` (crawl only, 10–100, default 100) |
| `catalog.semantic` | Search by meaning: `enabled` (default `false`), `aiBinding` (`AI`), `indexBinding` (`CATALOG_VECTORS`), `model` (`@cf/baai/bge-m3`), `perSync` (10–5000, default 500) |
| `ucp` | `{ enabled: true \| false }` – UCP catalog endpoint and profile; on by default with a catalog copy |
| `catalog.orderby` | Sort fields offered to agents. Default: feed → date, price, title; store-api → popularity, date, title, price; live → popularity, date, title |
| `catalog` (other) | `description` (used in texts), `excludeCategoryIds`, `hideUnpurchasable` (default `true`), `restRoute` (default `false`) |
| `analytics` | `log` (one JSON line per tool call, default `true`), `logQueries` (include search texts, default `false`). No IPs are logged. |
| `examples` | Example queries, slugs and IDs shown in parameter descriptions; they help models phrase good calls |
| `tools` | Per-tool description overrides: `{ search_products: { description } }` |
| `storeInfo` | Topics for `get_store_info`; `company` is always included in topic answers |
| `documents` | `llmsTxt`, `llmsFullTxt`: a string or `({ siteUrl, brand, updated, version }) => string` |
| `securityTxt` | `{ contact, expires, preferredLanguages }`; `npm run routes` warns 30 days before expiry |
| `agentCard` | `{ enabled: true, name, description, organization, skills, links }` – optional, not A2A |
| `discovery` | Optional description for `/.well-known/mcp.json` |

Tool, discovery and agent-card texts never call a copy "live"; if you override them (`tools`,
`discovery`, `agentCard`, `documents`), keep them honest too.

## Usage statistics

Each tool call writes one JSON line to Workers Logs: tool, outcome, total latency, `source: "mirror"` with
the D1 time (`db_ms`) or, in live mode, cache `HIT`/`MISS` and upstream latency, protocol version, filters
used and results returned. Each sync writes one `catalog_sync` line: whether the feed was unchanged,
products, offers, invalid items, changed and removed products, price changes, requests, duration, the
embedding progress and warnings (skipped items, products without a category), or the reason nothing was
published. `wrangler.example.toml` enables observability. With
`analytics.logQueries: true` the search texts are logged too; it is off by default because people can type
personal data into a search box. No IP addresses or headers are logged.

## WebMCP

[WebMCP](https://github.com/webmachinelearning/webmcp) lets an AI agent that runs *in the visitor's
browser* call your tools directly instead of clicking through pages. Cloudflare can expose this
server's tools to such agents without any code change (zone settings, beta):

| Setting | Value |
| --- | --- |
| `webmcp_enabled` | `on` – injects a small async `bridge.js` into HTML pages |
| `webmcp_packs` | `mcp-server-client` – registers this server's tools from `/mcp` |
| `webmcp_mcp_url` | `/mcp` |

The bridge does nothing in browsers without WebMCP, so regular visitors are not affected. Its calls come
from your own origin, which `allowedOrigins` admits; other origins are refused.

## Security and limits

- **Read-only.** The Worker only issues `GET` requests to your feed and the public Store API. It holds no
  store credentials and sends no cookies, so it always sees guest prices.
- **Narrow routes.** It is bound to the paths above only. A path that merely shares a prefix with one of
  them (`/llms.txt.bak`) is passed through to the origin untouched.
- **Request limits.** 16 KB body cap (checked on `Content-Length` and while streaming), `application/json`
  only, `Origin` checked on browser requests (`403` otherwise), batches capped as above.
- **Sync limits.** Feed download 120 s, other requests 30 s, the whole sync 8 minutes; 128 MB of feed text
  and 200,000 items at most; a Store API crawl stops at 50,000 products.
- **Validated before stored.** Every product is checked (numeric IDs, title, price, currency code and
  decimals) before it enters the copy; a malformed item is skipped and reported, never stored.
- **SQL.** Every value is a bound parameter; search words are matched as literals (`%` and `_` escaped).
- **Live mode upstream limits.** One Store API request per tool call, 8 s timeout covering the whole
  response, 512 KB response cap, `_fields` trimming, circuit breaker, a 60 s / 10 min Cache API layer that
  stores only validated, normalized answers.

## Limitations

- **CPU and memory.** A full sync parses the whole feed in one invocation: about 100–150 ms of CPU for 2,500
  offers, above the Workers Free plan's 10 ms limit. Use Workers Paid (default limit 30 s). The unchanged
  check is a few milliseconds. Feeds are limited to 6,000 offers (memory, see "Safety of the copy").
- **Feed parser.** A streaming reader for product feeds (comments, CDATA and any prefix for the Google
  namespace are handled; it is fuzz-tested against garbage), not a general XML parser: a feed it cannot read
  completely is rejected, never half-published.
- **Search at scale.** Matching is SQL (`LIKE`, JSON arrays, a recursive category query) over a few thousand
  products. For catalogs far larger, an FTS5 index and normalized category links would be the next step.
- **Feed freshness.** The copy is as fresh as the feed. Prices and stock that change between two feed
  builds are not seen until the next one; `data_as_of` says how old the data is.
- **What the feed leaves out**, the copy does not have: typically out-of-stock products (advertising feeds),
  SKUs unless the feed emits `g:mpn`, sales data (no popularity sort), short descriptions (the first 320
  characters of the description are used), and categories other than the primary one. Colour / size /
  material values are the feed's own words (`get_catalog_facets` lists them).
- **Price history** starts with the first published copy and keeps 180 days.
- JSON responses only: no SSE streams, no sessions, no server-to-client requests or notifications.
- Purchasability: a price above zero (and, from the Store API, `is_purchasable`). Draft and private
  products are never returned.
- Live mode: the circuit breaker is per isolate, not global; `_fields` needs WordPress 4.9.8 or newer.

## Upgrading from 3.x

4.0 changes the default: without `catalog.source`, the tools read a D1 copy of your product feed, and the
config must name the feed (`catalog.feed.url`). To keep the 3.x behaviour unchanged, set
`catalog: { source: 'live', … }`. To switch: add the feed URL, create the D1 database, add the cron trigger
and the binding (`npm run routes` prints both), optionally set `SYNC_KEY` with its skip rule, deploy, and
check the first `catalog_sync` log line. Review overridden texts (`tools`, `agentCard`, `documents`) that
promise "live" prices.

From 4.0 to 4.1: nothing to change in the config. The D1 schema changed (variant rows, price history,
staging tables); the first 4.1 sync drops the 4.0 tables and rebuilds the copy, during which the tools answer
"not ready yet" for one sync interval (or run `POST /mcp/sync`). From 4.1.0 to 4.1.1 (schema 3) the derived
tables are rebuilt the same way, while the price history and first appearances are kept. Add the two UCP routes (`npm run routes`) to
serve UCP, and optionally `ADMIN_KEY` and the semantic bindings.

## Development

```sh
npm test                              # node:test; Store API, feed, Cache API and D1 (node:sqlite) doubles
node scripts/routes.mjs --config store.config.example.mjs
```

The code is small and has no runtime dependencies: `src/worker.mjs` (routing, logging, cron, operator
endpoints), `src/mcp.mjs` (JSON-RPC, both protocol eras), `src/tools.mjs`, `src/mirror.mjs` (D1 schema and
reads), `src/sync.mjs` (staging and atomic publishing), `src/feed.mjs` (feed parsing and grouping),
`src/semantic.mjs` (embeddings), `src/ucp.mjs` (UCP catalog), `src/store-api.mjs`, `src/validate.mjs`,
`src/documents.mjs`, `src/config.mjs`. The D1 test double runs the real SQL on
`node:sqlite`; the SQL was also checked against Cloudflare's local D1 (workerd) with a real 10 MB feed.

## License

[MIT](LICENSE) © Dömötör Lugosi
