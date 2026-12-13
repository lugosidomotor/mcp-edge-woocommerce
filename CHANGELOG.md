# Changelog

## [3.0.1] – 2026-12-13

### Fixed

- **URLs with a query string missed the Worker.** Cloudflare matches route patterns against the whole URL,
  query string included, so an exact pattern such as `shop.example.com/llms.txt` did not match
  `/llms.txt?utm_source=x`; the request fell through to the origin (usually a 404). Every route pattern
  now ends with `*`, and `/mcp*` replaces the separate `/mcp` and `/mcp/` routes. `npm run routes` and
  `wrangler.example.toml` print the new patterns; existing deployments should replace their routes.

## [3.0.0] – 2026-12-13

First release as a reusable project. It succeeds a single-file Worker (2.0.0) that was written for one
shop with its data hard-coded.

### Changed

- All store-specific data moved to `store.config.mjs` (git-ignored); `store.config.example.mjs` documents
  every field. A broken config fails at startup with a list of every problem.
- Currency-neutral fields: the search arguments are `min_price` / `max_price` (were `min_price_huf` /
  `max_price_huf`), and products carry `price`, `regular_price`, `sale_price`, `price_range` and `currency`
  (were `price_huf`, …). Prices of currencies with decimals are no longer rounded to whole units.
- Documents and tools that have no config section are not served (e.g. no `storeInfo` → no `get_store_info`).

### Fixed

- **`search_products` returned zero-price products** that cannot be bought (catalogue-only items), first
  of all when sorting by price ascending. They are now filtered out by the Store API itself (`min_price`
  of one minor unit, so totals and pages stay right) and, as a safety net, after the response
  (`is_purchasable: false`). Every product has a `purchasable` field; `hideUnpurchasable: false` keeps them.
- **`per_page` above roughly 12 failed with "Temporary error … Please retry"**: 20 products with image
  srcsets made the Store API response larger than the 512 KB limit. Requests now ask for the returned
  fields only (`_fields`), which brings 20 products from ~890 KB to ~100 KB.
- **Arguments were not validated on the server.** Every tool call is checked against its input schema
  (types, ranges, enums, unknown arguments); all problems are listed in one `isError: true` result, and no
  upstream request is made.
- **"Please retry" was said for every failure.** Only timeouts, network errors, 408, 429 and 5xx say so;
  a 400 or 404 from the store, an oversized or unreadable response say retrying will not help.
- **`get_product_details` reported errors with `isError: false`**, and an unknown product ID came back as
  a "temporary" error. Missing arguments, unknown IDs and unknown slugs are now `isError: true` results with
  a clear message. Unknown tools remain JSON-RPC error `-32602`.
- HTML entities such as `&#8217;` are decoded in product and category names.

### Added

- `excluded_unpurchasable` and `note` (page past the end, no matches) in search results; `per_page` echoed.
- `npm run routes` (validates a config and prints the exact Worker routes), `npm run smoke <url>`
  (read-only checks against a deployed endpoint), tests for every tool and error path, CI.

## [2.0.0] – 2026-12-07

Single-file Worker for one shop: `llms.txt`, `llms-full.txt`, `security.txt`, UCP manifest, agent card,
MCP discovery and a read-only MCP endpoint over the WooCommerce Store API. Not published.
