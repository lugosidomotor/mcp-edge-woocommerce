<p align="center">
  <img src="assets/logo.svg" alt="" width="128" height="128">
</p>

<h1 align="center">mcp-edge-woocommerce</h1>

<p align="center">
  A read-only <a href="https://modelcontextprotocol.io">MCP</a> server and AI discovery files for any WooCommerce store,<br>
  running as a Cloudflare Worker on a few exact routes in front of the shop. No plugin, zero dependencies.
</p>

<p align="center">
  <a href="https://github.com/lugosidomotor/mcp-edge-woocommerce/actions/workflows/ci.yml"><img src="https://github.com/lugosidomotor/mcp-edge-woocommerce/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/MCP-2025--03--26-7F54B3" alt="MCP 2025-03-26">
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
- **Discovery files** so agents can find it: `llms.txt`, `llms-full.txt`, `/.well-known/mcp.json`,
  an agent card, a [UCP](https://ucp.dev) manifest and an RFC 9116 `security.txt`.

It runs at the edge, on exact routes only. Nothing is installed in WordPress, and the Worker never sees
storefront, cart, checkout or admin traffic.

```mermaid
flowchart LR
  A["AI agent / MCP client<br>(or an in-browser agent via WebMCP)"] -- "POST /mcp" --> W
  subgraph CF["Cloudflare (your zone)"]
    W["mcp-edge-woocommerce<br>Worker on 7 narrow routes"] <--> C[("Edge cache<br>60 s products · 10 min categories")]
  end
  W -- "1 GET per tool call<br>(public Store API, _fields only)" --> S["WooCommerce<br>/wp-json/wc/store/v1"]
```

## Endpoints

| Path | Content | Served when |
| --- | --- | --- |
| `/mcp`, `/mcp/` | MCP (JSON-RPC 2.0, Streamable HTTP, JSON responses); `GET` returns the server metadata | always |
| `/.well-known/mcp.json` | MCP server metadata and tool list | always |
| `/.well-known/agent-card.json` | Agent discovery card pointing at `/mcp` | always |
| `/llms.txt`, `/llms-full.txt` | Your short and long AI handbook (free text) | `documents.llmsTxt` / `llmsFullTxt` set |
| `/.well-known/ucp` | Universal Commerce Protocol manifest (MCP + Store API) | `ucp.merchant` set |
| `/.well-known/security.txt` | RFC 9116 contact | `securityTxt` set |

Each route pattern ends with `*` (`shop.example.com/llms.txt*`, `shop.example.com/mcp*`). Cloudflare
matches routes against the whole URL including the query string, so without the wildcard a link such as
`/llms.txt?utm_source=chatgpt.com` would skip the Worker and hit the origin.

## MCP tools

| Tool | What it returns |
| --- | --- |
| `search_products` | Products matching a keyword, category (ID or slug), price range and stock, sorted by popularity, date, price or title. 1–20 per page. Products that cannot be bought online are left out. |
| `get_product_details` | One product by ID or slug: price, stock, `purchasable`, description, attributes, up to five images. |
| `list_categories` | Non-empty categories with live product counts and URLs, optionally filtered by name or parent. |
| `get_store_info` | The answers you configure (company, showroom, shipping, payment, returns… any topics you like). |

Every product carries `price`, `regular_price`, `sale_price`, `currency`, `in_stock` and `purchasable`.

### Errors an agent can act on

- **Invalid arguments** (`per_page: 999`, a wrong type, an unknown argument) are checked on the server
  against the tool schema. The result is `isError: true` with every problem listed, for example
  `Invalid arguments for search_products: per_page must be between 1 and 20 (got 999).` No request reaches
  the store.
- **Not found** (unknown product ID or slug) and other answers the store refuses are `isError: true`
  results that say retrying will not help.
- **"Please retry"** appears only when it can help: a timeout, a network error, HTTP 408, 429 or 5xx.
- **Protocol errors** (unknown tool, unknown method, bad JSON) are JSON-RPC errors.

## Quick start

Requirements: a WooCommerce store behind Cloudflare (any plan) with the Store API reachable (it is by
default), Node.js 22+, and a Cloudflare account that can deploy Workers.

```sh
git clone https://github.com/lugosidomotor/mcp-edge-woocommerce.git
cd mcp-edge-woocommerce

cp store.config.example.mjs store.config.mjs   # describe your store (git-ignored)
npm test                                       # 39 tests, no network
npm run routes -- --zone example.com           # validates the config, prints the routes block

cp wrangler.example.toml wrangler.toml         # paste the routes block, pick a Worker name
npm run build                                  # bundle without deploying
npm run deploy                                 # wrangler deploy

npm run smoke -- https://shop.example.com      # read-only checks against the live endpoint
```

Then check one thing by hand: `curl https://shop.example.com/.well-known/mcp.json`.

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
| `catalog` | `description` (used in texts), `excludeCategoryIds`, `hideUnpurchasable` (default `true`) |
| `examples` | Example queries, slugs and IDs shown in parameter descriptions; they help models phrase good calls |
| `tools` | Per-tool description overrides: `{ search_products: { description } }` |
| `storeInfo` | Topics for `get_store_info`; `company` is always included in topic answers |
| `documents` | `llmsTxt`, `llmsFullTxt`: a string or `({ siteUrl, brand, updated, version }) => string` |
| `securityTxt` | `{ contact, expires, preferredLanguages }`; `npm run routes` warns 30 days before expiry |
| `ucp` | `{ merchant }`, published as is in the UCP manifest |
| `agentCard`, `discovery` | Optional name, description, organization, skills, extra links |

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

- **Read-only.** The Worker only issues `GET` requests to the public Store API. It holds no credentials.
- **Narrow routes.** It is bound to the paths above only. A path that merely shares a prefix with one of
  them (`/llms.txt.bak`) is passed through to the origin untouched.
- **Request limits.** 16 KB body cap (checked on `Content-Length` and while streaming), no JSON-RPC
  batches, `application/json` only, `Origin` checked on browser requests.
- **Upstream limits.** One Store API request per tool call, 8 s timeout, 512 KB response cap, edge cache
  (60 s for products, 10 min for categories). Responses are trimmed with `_fields`.

## Limitations

- JSON responses only: no SSE streams and no sessions. Protocol versions `2025-03-26` and `2024-11-05`.
- Search quality is WooCommerce's own product search.
- Purchasability follows the Store API's `is_purchasable` and price. Hidden or private products are not
  visible through the Store API, so they are never returned.
- `_fields` needs WordPress 4.9.8 or newer. On older sites, large pages can hit the 512 KB cap and return
  a "fewer results" error.

## Development

```sh
npm test                              # node:test, Store API and Cache API mocked
node scripts/routes.mjs --config store.config.example.mjs
```

The code is small and has no dependencies: `src/worker.mjs` (routing), `src/mcp.mjs` (JSON-RPC),
`src/tools.mjs`, `src/store-api.mjs`, `src/validate.mjs`, `src/documents.mjs`, `src/config.mjs`.

## License

[MIT](LICENSE) © Dömötör Lugosi
