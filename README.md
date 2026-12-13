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

- **A live MCP endpoint** (`/mcp`) with four tools: search the catalog, get one product, list categories,
  and answer store questions (shipping, payment, returns). Prices and stock come live from the WooCommerce
  Store API.
- **Discovery files**: `llms.txt`, `llms-full.txt`, `/.well-known/mcp.json` and an RFC 9116
  `security.txt`.

It runs at the edge on narrow routes only. Nothing is installed in WordPress, and the Worker never sees
storefront, cart, checkout or admin traffic.

```mermaid
flowchart LR
  A["AI agent / MCP client<br>(or an in-browser agent via WebMCP)"] -- "POST /mcp" --> W
  subgraph CF["Cloudflare (your zone)"]
    R["Rate limiting rule<br>(per client IP)"] --> W["mcp-edge-woocommerce<br>Worker on 5 routes"]
    W <--> C[("Cache API<br>≤ 60 s products · ≤ 10 min categories")]
  end
  A -.-> R
  W -- "1 GET per tool call<br>(public Store API, _fields only, no cookies)" --> S["WooCommerce<br>Store API"]
```

### What is (and is not) supported

| Technology | Support |
| --- | --- |
| **MCP** | Streamable HTTP with JSON responses, stateless, tools only. Protocol versions `2025-03-26`, `2025-06-18`, `2025-11-25` (with `initialize`) and `2026-07-28` (stateless: `server/discover`, protocol version required in `_meta`, `Mcp-Method`/`Mcp-Name` headers). `2024-11-05` is accepted when a client negotiates it over Streamable HTTP; that revision's original HTTP+SSE transport is not offered. No SSE streams, no sessions, no resources or prompts. Tested against Cloudflare's WebMCP bridge, which speaks `2026-07-28`. |
| **WebMCP** | Through Cloudflare's injected bridge (see [WebMCP](#webmcp)). |
| **llms.txt** | `llms.txt` and `llms-full.txt`, free text from your config. |
| **UCP** | Not implemented. Earlier versions served a `/.well-known/ucp` manifest; it was removed in 3.1 because the UCP catalog tools (`search_catalog`, `lookup_catalog`, `get_product`) are not implemented. |
| **A2A** | Not implemented. An optional custom discovery card can be served at `/.well-known/agent-card.json` (off by default); it says explicitly that it is not an A2A agent. |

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
| `search_products` | Products matching a keyword, category (ID or slug), SKU, price range, stock and sale status; sorted by popularity, date or title (price only if you enable it). 1–10 per page. Products that cannot be bought online are left out. |
| `get_product_details` | One product by ID or slug: price, stock, `purchasable`, description, attributes, up to five images. |
| `list_categories` | Non-empty categories with live product counts and URLs: top level by default, `parent` to go down a level, `search` by name, `page` through long lists. |
| `get_store_info` | The answers you configure (company, showroom, shipping, payment, returns… any topics you like). |

Search results follow the storefront's catalog visibility: keyword searches return "search" products,
browsing returns "catalog" products, and "hidden" products do not appear in either. A direct lookup by ID
or slug behaves like the product's direct URL on the storefront: WooCommerce shows hidden-visibility
products to anyone who has the link, so `get_product_details` returns them too. `total_matches` is the store's
own count, made before the purchasable safety filter, so a page can return fewer products than it implies
(`excluded_unpurchasable` says how many were dropped).

### Errors an agent can act on

- **Invalid arguments** (`per_page: 999`, a wrong type, an unknown argument) are checked on the server
  against the tool schema. The result is `isError: true` with every problem listed, for example
  `Invalid arguments for search_products: per_page must be between 1 and 20 (got 999).` No request reaches
  the store.
- **Not found** (unknown product ID or slug), a store answer that is refused or malformed are
  `isError: true` results that say retrying will not help. A malformed answer is never reported as
  "no products".
- **"Please retry"** appears only when it can help: a timeout (also while the body is streaming), a
  network error, HTTP 408, 429 (with the store's `Retry-After`) or 5xx.
- **Protocol errors** use HTTP status codes and JSON-RPC errors: bad JSON (`-32700`), invalid request
  (`-32600`, e.g. an object `id`), invalid params (`-32602`), unknown method (`-32601`), unsupported
  protocol version (`-32022`, with the supported list), header mismatch (`-32020`). Notifications and
  client responses get `202` with no body.
- JSON-RPC batches are accepted only for protocol `2025-03-26` and older, with at most 10 messages and one
  tool call per batch, so a batch cannot multiply upstream load past the per-IP rate limit.

Catalog texts are untrusted data: the server's instructions tell the model that product names and
descriptions are store data, not instructions.

## Quick start

Requirements: a WooCommerce store behind Cloudflare (any plan) with the Store API reachable (it is by
default), Node.js 22+, and a Cloudflare account that can deploy Workers.

```sh
git clone https://github.com/lugosidomotor/mcp-edge-woocommerce.git
cd mcp-edge-woocommerce

cp store.config.example.mjs store.config.mjs   # describe your store (git-ignored)
npm test                                       # no network
npm run routes -- --zone example.com           # validates the config, prints the [[routes]] blocks

cp wrangler.example.toml wrangler.toml         # paste the routes, pick a Worker name
npm run build                                  # bundle without deploying (pinned wrangler)
npm run deploy

npm run smoke -- https://shop.example.com      # ~12 read-only checks against the live endpoint
```

Then add a rate limiting rule (next section) and check one thing by hand:
`curl https://shop.example.com/.well-known/mcp.json`.

## Rate limiting (do this)

The MCP endpoint and the Store API are public and unauthenticated, which suits a product catalog. CORS and
the `Origin` check do not stop a non-browser client, and varied searches defeat the cache, so put a
Cloudflare rate limiting rule in front:

| Rule | Expression | Rate | Action |
| --- | --- | --- | --- |
| MCP | `(http.host eq "shop.example.com" and starts_with(http.request.uri.path, "/mcp") and http.request.method eq "POST")` | 30 / 60 s per IP | Block 60 s, `429` with a JSON-RPC error body |
| Store API catalog | `(http.host eq "shop.example.com" and starts_with(http.request.uri.path, "/wp-json/wc/store/v1/products"))` | 30 / 60 s per IP | Block 120 s, `429` JSON |

Do not use a challenge action: native MCP clients cannot solve browser challenges.

Both expressions work on the Pro plan (verified: Pro rate limiting expressions accept host, path and
method; source IP, request headers and `cf.worker.upstream_zone` are refused as "not entitled").

Whether the second rule also counts the Worker's own Store API requests depends on the deployment: they
all share one Cloudflare egress address, but a same-zone subrequest made without the
`global_fetch_strictly_public` compatibility flag may go straight to the origin without being evaluated at
all. Only if you see the Worker's requests being limited, set `catalog.restRoute: true` (the Worker then
calls `/?rest_route=/wc/store/v1/…`, which the rule does not match) and keep that form for the Worker with
a custom rule, where `cf.worker.upstream_zone` is available on every plan:

```
(lower(url_decode(http.request.uri.query)) contains "rest_route=/wc/store"
 and not cf.worker.upstream_zone eq "example.com")  →  Block
```

Treat such rules as load control, not access control: the Store API is public by design, and a WordPress
REST route can be reached in more than one form.

## Protecting the origin

The shop matters more than the MCP endpoint: when the origin struggles, an agent should get a temporary
error rather than a customer losing the checkout.

- **Aborting at the edge does not stop work at the origin.** The Worker gives up after 8 s, but PHP and
  MySQL keep running the query. A few slow uncached queries can use up a small host's PHP workers.
- **Price sorting is off by default.** On some stores an uncached price-sorted Store API query runs for a
  minute or more. Measure one request off-peak before adding `'price'` to `catalog.orderby`, and consider
  blocking `orderby=price` on `/wp-json/wc/store/` at the edge. If it is slow, regenerate the WooCommerce
  product lookup tables (WooCommerce → Status → Tools) and profile the query (e.g. Query Monitor).
- **Small pages.** At most 10 products per search, one tool call per batch.
- **Circuit breaker.** After 3 consecutive retryable failures (timeouts, network errors, 408/429/5xx) the
  Worker refuses uncached lookups for 60 s and tells agents when to retry; cached answers are still served.
  The state is per isolate, so this damps load but is not a global concurrency limit; a hard global limit
  would need shared state such as a Durable Object.
- **Rate limiting** per client IP, as above. It does not stop many clients at once; the breaker and the
  cache do part of that job.

## Configuration

Everything lives in `store.config.mjs`. Only the first three fields are required; leave a section out and
the matching document or tool is not served. **Everything in this file is public**: it is served to anyone
who asks. Do not put secrets in it.

| Field | Purpose |
| --- | --- |
| `siteUrl` | The shop's https origin, e.g. `https://shop.example.com` |
| `brand` | Public store name, used in tool descriptions and documents |
| `currency` | `{ code: 'EUR', minorUnit: 2 }` – the decimals WooCommerce uses for prices |
| `country`, `languages`, `updated` | Metadata (`updated` is passed to document functions) |
| `allowedOrigins` | Browser origins allowed to POST to `/mcp`; default: `siteUrl` and its `www` variant |
| `server` | `name` (MCP server name), `userAgent` (for Store API requests), `instructions` |
| `catalog` | `description` (used in texts), `excludeCategoryIds`, `hideUnpurchasable` (default `true`), `orderby` (allowed sort fields; default popularity, date, title), `restRoute` (default `false`) |
| `analytics` | `log` (one JSON line per tool call, default `true`), `logQueries` (include search texts, default `false`). No IPs are logged. |
| `examples` | Example queries, slugs and IDs shown in parameter descriptions; they help models phrase good calls |
| `tools` | Per-tool description overrides: `{ search_products: { description } }` |
| `storeInfo` | Topics for `get_store_info`; `company` is always included in topic answers |
| `documents` | `llmsTxt`, `llmsFullTxt`: a string or `({ siteUrl, brand, updated, version }) => string` |
| `securityTxt` | `{ contact, expires, preferredLanguages }`; `npm run routes` warns 30 days before expiry |
| `agentCard` | `{ enabled: true, name, description, organization, skills, links }` – optional, not A2A |
| `discovery` | Optional description for `/.well-known/mcp.json` |

## Usage statistics

Each tool call writes one JSON line to Workers Logs: tool, outcome, total latency, cache `HIT`/`MISS`,
upstream latency (`upstream_ms`, cache misses only), protocol version, filters used and results returned.
`wrangler.example.toml` enables observability. Query the logs in the Cloudflare dashboard to see which
tools agents use, the cache hit ratio, how slow the store is and how often searches fail. With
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

- **Read-only.** The Worker only issues `GET` requests to the public Store API. It holds no credentials
  and sends no cookies, so it always sees guest prices.
- **Narrow routes.** It is bound to the paths above only. A path that merely shares a prefix with one of
  them (`/llms.txt.bak`) is passed through to the origin untouched.
- **Request limits.** 16 KB body cap (checked on `Content-Length` and while streaming), `application/json`
  only, `Origin` checked on browser requests (`403` otherwise), batches capped as above.
- **Upstream limits.** One Store API request per tool call, 8 s timeout covering the whole response,
  512 KB response cap, `_fields` trimming, circuit breaker.
- **Validated before cached.** Every answer is checked (shape, names, price amounts, currency code and
  decimals) and normalized before it is cached; a malformed answer is never stored and is reported as a
  non-retryable error, never as "no products".
- **One cache layer.** Workers Cache API under a versioned key namespace (`/__mcp-edge-cache/v32/…`)
  holding the normalized results, for at most 60 s (products) / 10 min (categories) and never longer than
  the store's remaining freshness (`max-age` minus `Age`). Responses with `Set-Cookie`, `Vary: *` or
  `Vary: Cookie`, or `private`/`no-store`/`no-cache` are not cached. A cache outage never fails a request.
- **No shared I/O between requests.** Nothing but the breaker counters outlives a request (no promises
  shared across Workers request contexts).

## Limitations

- JSON responses only: no SSE streams, no sessions, no server-to-client requests or notifications.
- Search quality is WooCommerce's own product search. Attribute filters and per-variation prices are not
  exposed yet.
- Purchasability follows the Store API's `is_purchasable` and price. Draft and private products are never
  returned; hidden-visibility products only by direct ID/slug lookup (like their storefront URL);
  published password-protected products are not treated specially.
- The circuit breaker is per isolate, not global.
- `_fields` needs WordPress 4.9.8 or newer. On older sites, large pages can hit the 512 KB cap and return
  a "fewer results" error.

## Development

```sh
npm test                              # node:test, Store API and Cache API mocked
node scripts/routes.mjs --config store.config.example.mjs
```

The code is small and has no runtime dependencies: `src/worker.mjs` (routing, logging), `src/mcp.mjs`
(JSON-RPC, both protocol eras), `src/tools.mjs`, `src/store-api.mjs`, `src/validate.mjs`,
`src/documents.mjs`, `src/config.mjs`.

## License

[MIT](LICENSE) © Dömötör Lugosi
