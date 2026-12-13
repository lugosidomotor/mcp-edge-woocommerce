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

- **An MCP endpoint** (`/mcp`) with four tools: search the catalog, get one product (with its variants),
  list categories, and answer store questions (shipping, payment, returns).
- **A catalog copy in Cloudflare D1**, built from the **product feed** you already publish for Google or
  Meta. Agents read the copy, so **no agent request ever reaches your shop**, whatever it searches or sorts by.
- **Discovery files**: `llms.txt`, `llms-full.txt`, `/.well-known/mcp.json` and an RFC 9116
  `security.txt`.

It runs at the edge on narrow routes only. Nothing is installed in WordPress, and the Worker never sees
storefront, cart, checkout or admin traffic.

```mermaid
flowchart LR
  A["AI agent / MCP client<br>(or an in-browser agent via WebMCP)"] -- "POST /mcp" --> R
  subgraph CF["Cloudflare (your zone)"]
    R["Rate limiting rule<br>(per client IP)"] --> W["mcp-edge-woocommerce<br>Worker on 5 routes"]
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
| **UCP** | Not implemented. Earlier versions served a `/.well-known/ucp` manifest; it was removed in 3.1 because the UCP catalog tools (`search_catalog`, `lookup_catalog`, `get_product`) are not implemented. |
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
    W->>S: GET /products/categories (no products rendered)
    S-->>W: category tree: IDs, slugs, URLs
    W->>W: group variants · match categories · hash every row
    W->>D: write changed rows, remove deleted products,<br>data_as_of = lastBuildDate (one batch at the end)
  end
  W->>D: release the lease
```

A server that ignores the `Range` header answers with the whole feed, which is then used directly (no
second download). A feed without a build date is downloaded on every sync and compared row by row; nothing
is written when nothing changed.

Measured on a real shop (2,574 offers in a 10 MB feed, 0.7 MB gzip-compressed): the unchanged check
takes one 8 KB request and a few milliseconds; a full sync parses the feed in about 100–150 ms of CPU and
writes 1,599 products to D1 in half a second the first time, only the changed rows after that.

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

- **A failed sync changes nothing.** Any error (timeout, HTTP error, unreadable feed, time budget of 8
  minutes) ends the sync; the copy keeps serving its previous data until that is older than `maxAgeMinutes`.
- **Deletions need a complete read.** Products are only removed when the feed ended properly (`</rss>`)
  and had no malformed items (Store API crawl: every product the store counted was read).
- **Shrink guard.** A catalog that shrinks by more than `maxShrinkPercent` (default 50 %) is only applied
  when the next sync sees the same number.
- **Changed rows only.** Every row carries a hash; an unchanged product is never rewritten. A sync is a
  handful of D1 queries however large the catalog (rows travel as one JSON parameter per statement).
- **One sync at a time**: a lease in D1.
- **The category tree is optional.** If the store's PHP is busy, the feed is still synced with the
  previous tree.
- **Streaming parse.** The feed is processed item by item; memory does not grow with the feed.

### Feed requirements

- RSS 2.0 or Atom with the Google namespace (`xmlns:g="http://base.google.com/ns/1.0"`): the format of
  Google Merchant Center and Meta catalog feeds. CSV / TSV feeds are not read.
- `g:id` and `g:item_group_id` are the WooCommerce product and variation IDs (numbers), as most WooCommerce
  feed plugins emit them. Items with other IDs are skipped (and reported in the sync log).
- `g:title`, `g:price` (`"49900 HUF"`, `"129.90 EUR"`) and `g:link` on every item.
- Recommended: a `<lastBuildDate>` (RSS) or `<updated>` (Atom) near the top of the file, and a web server
  that honours `Range` (static files usually do). Without them the whole feed is downloaded on every sync.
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

Each route pattern ends with `*` (`shop.example.com/llms.txt*`, `shop.example.com/mcp*`). Cloudflare
matches routes against the whole URL including the query string, so without the wildcard a link such as
`/llms.txt?utm_source=chatgpt.com` would skip the Worker and hit the origin.

## MCP tools

All tools are read-only (`readOnlyHint: true`) and declare an `outputSchema`; from protocol `2025-06-18`
on, results carry `structuredContent` next to the JSON text.

| Tool | What it returns |
| --- | --- |
| `search_products` | Products matching a keyword, category (ID or slug, subcategories included), SKU, price range, stock and sale status; sorted by date, price or title (feed copy), popularity too (Store API crawl or live). 1–10 per page with exact totals. Products that cannot be bought online are left out. |
| `get_product_details` | One product by ID, variant ID or slug: price (range), stock, `purchasable`, description, attributes, up to five images, and from a feed copy its **variants** with their own price, stock and attributes. |
| `list_categories` | Categories with products, with counts (subcategories included) and URLs: top level by default, `parent` to go down a level, `search` by name, `page` through long lists. |
| `get_store_info` | The answers you configure (company, showroom, shipping, payment, returns… any topics you like). |

Answers from the catalog copy carry `data_as_of`. Matching:

- **Keywords**: every word must occur in the product name, a variant name, a SKU / GTIN or a variant
  attribute, case- and accent-insensitive (`barszek` finds *bárszék*). Without an explicit sort, products
  whose own name matches come first. (The Store API matches the whole query as one substring of the title
  or SKU; the copy finds at least as much.)
- **Price range**: a product matches when its price range overlaps the requested one (as the Store API's
  price filter does).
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
products, offers, changed and removed rows, requests, duration and warnings (skipped items, products
without a category, an incomplete feed). `wrangler.example.toml` enables observability. With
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

- **CPU.** A full sync parses the whole feed in one invocation: about 100–150 ms of CPU for 2,500 offers,
  above the Workers Free plan's 10 ms limit. Use Workers Paid (default limit 30 s). The unchanged check is a
  few milliseconds.
- **Feed freshness.** The copy is as fresh as the feed. Prices and stock that change between two feed
  builds are not seen until the next one; `data_as_of` says how old the data is.
- **What the feed leaves out**, the copy does not have: typically out-of-stock products (advertising feeds),
  SKUs unless the feed emits `g:mpn`, sales data (no popularity sort), short descriptions (the first 320
  characters of the description are used), and categories other than the primary one.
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

## Development

```sh
npm test                              # node:test; Store API, feed, Cache API and D1 (node:sqlite) doubles
node scripts/routes.mjs --config store.config.example.mjs
```

The code is small and has no runtime dependencies: `src/worker.mjs` (routing, logging, cron),
`src/mcp.mjs` (JSON-RPC, both protocol eras), `src/tools.mjs`, `src/mirror.mjs` (D1 schema and reads),
`src/sync.mjs` (the sync), `src/feed.mjs` (feed parsing and grouping), `src/store-api.mjs`,
`src/validate.mjs`, `src/documents.mjs`, `src/config.mjs`. The D1 test double runs the real SQL on
`node:sqlite`; the SQL was also checked against Cloudflare's local D1 (workerd) with a real 10 MB feed.

## License

[MIT](LICENSE) © Dömötör Lugosi
