# Changelog

## [4.1.2] – 2026-12-14

### Fixed

- **The change check works when the server ignores `Range`.** Some servers (seen with LiteSpeed while it
  serves a brotli-compressed copy) answer the 8 KB range request with the whole feed, and send no ETag or
  Last-Modified. The whole feed was then parsed just to find that nothing changed – on a real shop about half
  of the half-hourly runs, 5–6 s and 0.6 s of CPU each. Now the first few KB of such an answer are read for
  the build date; the same build cancels the download there, a new build is parsed from the same answer.

## [4.1.1] – 2026-12-14

Fixes from a review of 4.1.0, and the memory use of a full sync cut by more than half.

### Fixed

- **Memory.** A full sync no longer holds the catalog several times over: products are built one at a
  time, changed ones are staged in chunks right away, unchanged ones leave only their ID, and price changes /
  first appearances are computed in SQL. Offers are copied into their own strings: V8 substrings kept every
  read buffer of the feed alive (33 MB → 12 MB for 2,574 offers). Measured: 7,722 offers sync with the heap
  capped at 96 MB; the offer limit is now 6,000 (was 10,000, which did not fit).
- **Staging is fenced** like publishing, and so is the failure bookkeeping: a run that lost its lease changes
  nothing, not even `last_error`.
- **A product with one invalid item keeps its whole previous version** instead of being rebuilt from its
  valid variants.
- **Sale and SKU / GTIN filters are variant-level**, together with price, stock, colour, size and material.
- **UCP search**: the featured (first) variant is one that matches the search; a snapshot published between
  the two reads of a search no longer breaks it (one retry, then missing products are left out).
- **Unclosed items** reject the feed instead of silently merging two products; the fuzz test now also checks
  that no item carries two products.
- **Schema migrations keep history**: derived tables are rebuilt, the price history, first appearances
  (moved to `product_history`) and the embedding bookkeeping are kept (schema 3; 4.1.0 data is migrated).
- **Embeddings**: the model name is part of the hash (a new model re-embeds everything); a persistent gap
  between the Vectorize index and the record is reconciled; an index with other dimensions is reported.

## [4.1.0] – 2026-12-14

New capabilities of the catalog copy, a UCP catalog endpoint, and the fixes of an external review of 4.0.

### Fixed (review of 4.0)

- **Atomic publishing.** A sync used to write products in several batches before setting `data_as_of`; a
  failure in between left a mix of old and new rows. Changed rows now go to staging tables and one D1
  transaction publishes everything; a failure anywhere leaves the published copy as it was.
- **Incomplete reads publish nothing.** A cut-off feed, more than 1 % invalid items (one is tolerated) or an
  unstable Store API crawl no longer update rows or `data_as_of`, and the feed build is not recorded, so the
  next run reads the same build again. `checked_at`, `last_attempt_at`, `last_success_at` and `data_as_of`
  are kept apart.
- **Unknown availability is `unknown`**, not "in stock". New `stock_status` field everywhere (`instock`,
  `onbackorder`, `outofstock`, `unknown`); `in_stock` keeps WooCommerce's meaning.
- **Currency validation.** Feed prices must be in the store currency, a sale price in the same currency;
  amounts must be finite and fit in safe integers. `g:sale_price_effective_date` is honoured, and the moment
  a sale starts or ends forces a re-read.
- **No redirects, no key leaks.** Sync requests use `redirect: 'manual'` and refuse 3xx answers; `SYNC_KEY`
  is sent to the shop's own origin only.
- **Variant-level matching.** Keywords, price, stock and colour / size / material are checked on one and the
  same variant (new `product_variants` table); results say which variants matched.
- **Lease fencing.** Every statement of the publishing transaction checks the lease: a run that lost it
  publishes nothing.
- **Shrink guard with a checksum** of the product set, not just the count.
- **Feed reader**: XML comments, `</item>` inside CDATA and any prefix bound to the Google namespace are
  handled; fuzz-tested; linear in the feed size whatever the chunk sizes (a single-chunk body was quadratic).
- Memory: offers are compacted while streaming; feeds are limited to 10,000 offers (README states why).
- ETag / Last-Modified are sent with the change check (`304` → unchanged).

### Added

- Tools: `get_products` (up to 20 at once), `find_similar_products`, `get_catalog_facets` (count, price range,
  stock, categories, colours / sizes / materials with counts), `get_catalog_changes` (price drops, increases,
  new products from a 180-day price history). `search_products` gains `color`, `size`, `material` and
  `matching_variant_ids`.
- **Search by meaning** (optional, `catalog.semantic`): Workers AI embeddings (`@cf/baai/bge-m3`) in
  Vectorize; only changed products are embedded, at most `perSync` per run; `match: "meaning"` in
  `search_products`, nearest neighbours in `find_similar_products`.
- **UCP catalog** (`2026-08-25`): `/.well-known/ucp` profile and `/ucp/mcp` with `search_catalog`,
  `lookup_catalog` and `get_product` (variant selection with relaxation, `exists` / `available` per option
  value), ISO 4217 minor-unit amounts, UCP error responses. No cart or checkout. On by default with a catalog
  copy (`ucp: { enabled: false }` to switch off).
- **Operator endpoints** with an `ADMIN_KEY` secret: `POST /mcp/sync` (sync now) and `GET /mcp/status`
  (health, freshness, consecutive failures, last result) for alerting.
- Tool results above 512 KB are refused with a clear message instead of being sent.
- D1 schema versioning: a copy from another version is dropped and rebuilt by the next sync.
- README: variant-level matching, atomic publishing in the sync diagram, UCP (with a diagram), search by
  meaning, operator endpoints and suggested alerts.

## [4.0.0] – 2026-12-13

Agents no longer reach the shop. The tools read a copy of the catalog in Cloudflare D1, built from the
product feed the store already publishes for Google or Meta.

### Breaking

- **New default `catalog.source: 'feed'`**: the config must name the feed (`catalog.feed.url`), and the
  Worker needs a D1 binding and a cron trigger (`npm run routes` prints both). `catalog.source: 'live'`
  keeps the 3.x behaviour unchanged.

### Added

- **Catalog mirror in D1** (`src/mirror.mjs`), read by `search_products`, `get_product_details` and
  `list_categories`; every answer carries `data_as_of`. Data older than `catalog.mirror.maxAgeMinutes`
  (default 36 h for a feed) is not served: agents get a retryable "out of date" error instead.
- **Feed source** (`src/feed.mjs`): Google Merchant / Meta RSS or Atom feeds. An 8 KB Range request per
  sync detects a new build (`lastBuildDate`); the whole feed is only downloaded then, parsed as it streams in.
  Variations are grouped into their parent product (name recovered from the variant titles, price range,
  stock), and `get_product_details` returns the **variants** with their own price, stock and attributes; a
  variant ID finds its product. Categories: one light Store API request for the tree; products are matched
  by their category path, then by the category slugs in their URL, then by a unique name.
- **Store API crawl source** (`catalog.source: 'store-api'`) for stores without a feed: products in
  WooCommerce's popularity order (deterministic paging), visibility from totals, newest-product ranking.
- **Scheduled sync** (`src/sync.mjs`): requests one after another with a pause, 8-minute budget, lease in
  D1, only changed rows written (hash per row; rows travel as one JSON parameter per statement), deletions
  only after a complete read without malformed items, shrink guard (a catalog shrinking by more than 50 %
  is applied only when the next sync confirms it), previous category tree kept when the store is busy. One
  `catalog_sync` log line per run. Optional `SYNC_KEY` secret, sent as `X-MCP-Edge-Sync` for a WAF skip
  rule.
- Search over the copy: every word, case-, accent- and dash-insensitive, in names, variant names, SKUs /
  GTINs and variant attributes; products whose own name matches first by default; exact totals; price
  sorting at no cost to the shop.
- README: how the copy works, with diagrams (architecture, sync sequence, variant grouping, freshness),
  feed requirements, Cloudflare rules, upgrading from 3.x.

### Changed

- `list_categories` counts in mirror mode: browsable products in the copy, subcategories included.
- Tool, discovery and agent-card texts no longer say "live" for a copy.
- Default sort fields depend on the source (feed: date, price, title).
- Usage log lines carry `source: "mirror"` and `db_ms` for mirror reads.

## [3.2.0] – 2026-12-13

Origin protection first: the shop matters more than the MCP endpoint. Follows a second external review.

### Added

- **Circuit breaker** (per isolate): after 3 consecutive retryable failures (timeouts, network errors,
  408/429/5xx) uncached lookups are refused for 60 s with a "retry in N s" answer; cached answers are still
  served; the first request after the pause probes the origin and one more failure reopens the circuit.
- Usage log lines carry `cache` (`HIT`/`MISS`) and `upstream_ms`.
- README section "Protecting the origin".

### Changed

- **Price sorting is opt-in**: `catalog.orderby` defaults to popularity, date and title.
- `search_products` returns at most **10** products per page (was 20); a batch may contain at most **one**
  tool call (was 5).
- **Answers are validated and normalized before they are cached**, and the cache holds the normalized
  result (namespace `v32`): product names, price amounts, currency code and `currency_minor_unit` (0–4) are
  checked; a malformed answer is never stored.
- 2026-07-28 requests must carry `params._meta["io.modelcontextprotocol/protocolVersion"]`
  (`clientCapabilities` is not enforced: no capability is required).
- Cache freshness: `Age` is subtracted from `max-age`, `s-maxage` wins, quoted values are read, and
  `Vary: *` / `Vary: Cookie` answers are not cached.
- `Retry-After` HTTP dates are converted to seconds.
- README: Pro-plan rate limiting expressions (host/path/method, verified), `restRoute` only when the
  Worker's requests are actually counted, hidden-visibility products on direct lookups, `2024-11-05` over
  Streamable HTTP only.

### Removed

- The in-isolate "singleflight" request sharing: sharing one request's pending I/O with another is unsafe
  across Workers request contexts, and the benefit was negligible.

### Fixed

- An out-of-range `currency_minor_unit` (e.g. 999) caused "Internal error" and the bad answer could stay in
  the cache; it is now a non-retryable "unexpected response" and is not cached.

## [3.1.0] – 2026-12-13

Protocol compliance, honest discovery documents and hardening, after an external review and a production
incident (uncached price-sorted Store API queries took 45–93 s on the origin and a handful of them made the
shop's dynamic pages time out).

### Added

- **MCP protocol versions `2025-06-18`, `2025-11-25` and `2026-07-28`.** Legacy clients still use
  `initialize`; 2026-07-28 clients are served statelessly (`server/discover`, version in `_meta` and the
  `MCP-Protocol-Version` header, required `Mcp-Method` / `Mcp-Name` headers, `resultType`, `ttlMs` and
  `cacheScope` on lists, unknown methods `404`).
- Tool `title`, `annotations` (`readOnlyHint: true`, …) and `outputSchema`; `structuredContent` in results
  from 2025-06-18 on.
- `search_products`: `on_sale` and `sku` filters. `list_categories`: `page`, totals, top level by default.
- `catalog.orderby` (allowed sort fields, e.g. without `price`), `catalog.restRoute` (call the Store API as
  `/?rest_route=…` so edge rate limits on `/wp-json/wc/store/` do not count the Worker), `analytics`
  (one JSON log line per tool call; search texts only on request; no IPs).
- Rate limiting guide in the README, including the Pro-plan workaround.

### Changed

- `GET`, `HEAD` and `DELETE` on `/mcp` answer `405` (no SSE stream, no sessions) instead of returning the
  metadata JSON; the metadata stays at `/.well-known/mcp.json`, which now lists the protocol versions.
- Requests without `id` are notifications and get `202` with no body (a `ping` without `id` used to get a
  reply). An `id` must be a string or an integer; `params` must be an object. Unsupported
  `MCP-Protocol-Version` values get `400` with the supported list.
- JSON-RPC batches are accepted for protocol `2025-03-26` and older only (at most 10 messages, 5 tool
  calls); refused from `2025-06-18` on.
- Search results follow the storefront's catalog visibility (`search` for keyword searches, `catalog` for
  browsing): products with "hidden" visibility were returned before.
- One cache layer (Cache API) under a versioned namespace; the `cf.cacheTtl` / `cacheEverything` layer is
  gone. Cookie-bearing or `private`/`no-store` answers are not cached, TTLs never exceed the origin's
  `max-age`, cache failures never fail a request, identical concurrent requests share one fetch.
- Tool result text is compact JSON. Server instructions say that catalog texts are data, not instructions.
- `npm run routes` prints `[[routes]]` tables (safe next to other TOML tables). Wrangler is pinned
  (`4.173.1`). The smoke test no longer runs a price-sorted search and takes `--missing-id`.

### Removed

- **The `/.well-known/ucp` manifest** and the `ucp` config section: it advertised UCP catalog
  capabilities whose tools are not implemented. A config that still has `ucp` fails with an explanation.
- The agent card is no longer served by default (`agentCard.enabled: true` to opt in); it no longer
  carries A2A-style capability claims and states that it is not an A2A agent.

### Fixed

- A malformed Store API answer (e.g. an object instead of a list) was reported as "no products"; it is now
  a non-retryable error.
- A timeout or broken connection while the response body was streaming became an "internal error"; it is
  now a retryable upstream error. The store's `Retry-After` is passed on.
- Prices above the safe range (`max_price: 1e308`) reached the store as `Infinity`; prices are capped at
  1,000,000,000 and checked after conversion.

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
