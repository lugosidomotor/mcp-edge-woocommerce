/**
 * The scheduled catalog sync: product feed (default) or Store API crawl → D1 (see src/mirror.mjs).
 *
 * The store's load does not depend on agent traffic any more: the tools only read D1.
 *
 * Feed source (catalog.source 'feed', src/feed.mjs), every `syncMinutes`:
 *  1. one Range request for the first 8 KB of the feed: same build date as last time → done;
 *  2. otherwise the whole feed (a static file, typically gzip-compressed), parsed as it streams in;
 *  3. one light Store API request for the category tree (no products are rendered by PHP).
 *
 * Store API source (catalog.source 'store-api'), every `syncMinutes`, about N / pageSize + 4 requests:
 *  1. every published product, `pageSize` per page, in WooCommerce's popularity order (total sales, then
 *     newest ID: a deterministic order, so pages do not overlap) – this order is the popularity ranking;
 *  2. the IDs of hidden products, and the totals visible in the catalog and in search (one product per
 *     request) – a full ID list is only fetched when a store has "catalog only" or "search only" products;
 *  3. one page of the newest products (date ranking);
 *  4. all categories in one request.
 * Requests run strictly one after another, with a pause in between.
 *
 * Safety (both sources):
 *  - Any failed request (timeout, HTTP error, malformed answer, time budget) ends the sync and the copy
 *    keeps its previous content; the tools serve it until its data is older than maxAgeMinutes.
 *  - Products are only deleted from the copy after a complete read (feed: the document ended properly;
 *    Store API: every product counted by the store was read) without malformed items, and a catalog that
 *    shrank by more than maxShrinkPercent is only applied when the next sync sees the same number.
 *  - Only changed rows are written (a hash per row); a sync needs a handful of D1 queries.
 *  - A lease in D1 keeps two syncs from running at the same time.
 */
import { buildRecords, categoryIndex, FeedError, feedBuild, HEAD_BYTES, parseItem, readFeed, toOffer } from './feed.mjs';
import { CATEGORY_COLUMNS, DETAIL_COLUMNS, fold, PRODUCT_COLUMNS, SCHEMA, upsertSql } from './mirror.mjs';
import { numberHeader, readBoundedText, storeApiUrl } from './store-api.mjs';
import { CATEGORY_FIELDS, DETAIL_FIELDS, expectCategoryList, formatCategory, formatFull } from './tools.mjs';

export const SYNC_TIMEOUT_MS = 30_000;
export const FEED_TIMEOUT_MS = 120_000;
export const SYNC_PAUSE_MS = 500;
export const SYNC_MAX_BYTES = 16 * 1024 * 1024;
export const SYNC_DEADLINE_MS = 8 * 60_000;
export const SYNC_HEADER = 'X-MCP-Edge-Sync';
const LEASE_MS = 15 * 60_000;
const MAX_PRODUCTS = 50_000;
const CHUNK_BYTES = 400 * 1024;
const STATEMENTS_PER_BATCH = 4;
const PRODUCT_FIELDS = [...DETAIL_FIELDS, 'is_on_backorder'].join(',');

export class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SyncError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sha1(text) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** An amount in minor units ("12900" or 12900) as an integer, else null. */
function minor(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const n = typeof value === 'number' ? value : /^-?\d+$/.test(String(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

/** JSON arrays of at most CHUNK_BYTES each (one per upsert statement). */
function chunkJson(rows) {
  const chunks = [];
  let current = [];
  let size = 2;
  for (const row of rows) {
    const text = JSON.stringify(row);
    if (current.length && size + text.length + 1 > CHUNK_BYTES) {
      chunks.push(`[${current.join(',')}]`);
      current = [];
      size = 2;
    }
    current.push(text);
    size += text.length + 1;
  }
  if (current.length) {
    chunks.push(`[${current.join(',')}]`);
  }
  return chunks;
}

/**
 * @param {object} o
 * @param {object} o.cfg       normalized config (catalog.source 'feed' or 'store-api')
 * @param {object} o.db        D1 database
 * @param {object} [o.env]     Worker env (SYNC_KEY → sent as the X-MCP-Edge-Sync header)
 * @param {Function} o.fetch
 * @returns {Promise<object>}  a summary for the log; never throws
 */
export async function syncCatalog({
  cfg,
  db,
  env = {},
  fetch: fetchImpl,
  now = () => Date.now(),
  pauseMs = SYNC_PAUSE_MS,
  timeoutMs = SYNC_TIMEOUT_MS,
  feedTimeoutMs = FEED_TIMEOUT_MS,
  maxBytes = SYNC_MAX_BYTES,
  deadlineMs = SYNC_DEADLINE_MS,
}) {
  const started = now();
  const lease = `${started + LEASE_MS}|${crypto.randomUUID()}`;
  const stats = { requests: 0 };
  let leased = false;
  const headers = { 'User-Agent': cfg.server.userAgent, ...(env.SYNC_KEY ? { [SYNC_HEADER]: env.SYNC_KEY } : {}) };

  /** One request to the store, after a pause, within the time budget. */
  async function request(url, init, label, timeout = timeoutMs) {
    if (now() - started > deadlineMs) {
      throw new SyncError(`the sync ran out of time after ${stats.requests} requests`);
    }
    if (stats.requests > 0 && pauseMs > 0) {
      await sleep(pauseMs);
    }
    stats.requests++;
    try {
      return await fetchImpl(url, { method: 'GET', ...init, headers: { ...headers, ...init.headers }, signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new SyncError(timedOut ? `${label}: no answer within ${timeout / 1000} s` : `${label}: the store could not be reached`);
    }
  }

  async function getJson(pathAndQuery) {
    const label = pathAndQuery.split('?')[0];
    const resp = await request(storeApiUrl(cfg.siteUrl, cfg.catalog.restRoute, pathAndQuery), { headers: { Accept: 'application/json' } }, label);
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new SyncError(`${label}: the store answered HTTP ${resp.status}`);
    }
    let body;
    try {
      body = await readBoundedText(resp.body, maxBytes);
    } catch {
      throw new SyncError(`${label}: the answer broke off or timed out`);
    }
    if (!body.ok) {
      throw new SyncError(`${label}: the answer is larger than ${Math.round(maxBytes / 1048576)} MB`);
    }
    try {
      return { data: JSON.parse(body.text), total: numberHeader(resp, 'X-WP-Total'), pages: numberHeader(resp, 'X-WP-TotalPages') };
    } catch {
      throw new SyncError(`${label}: the answer is not JSON`);
    }
  }

  /** The category tree, formatted. */
  async function fetchCategories() {
    const cats = await getJson(`/products/categories?hide_empty=false&_fields=${CATEGORY_FIELDS.join(',')}`);
    const problem = expectCategoryList(cats.data);
    if (problem) {
      throw new SyncError(`/products/categories: ${problem}`);
    }
    return cats.data.map((c) => formatCategory(c, cfg));
  }

  // -------------------------------------------------------------------------------------------------------
  // Feed source
  // -------------------------------------------------------------------------------------------------------
  async function readFeedSource(meta) {
    const url = cfg.catalog.feedUrl;
    const force = !meta.data_as_of || Boolean(meta.pending_shrink); // first sync, or a shrink to confirm
    let resp = null;
    let build = null;
    if (!force) {
      const head = await request(url, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}`, Accept: 'application/xml, text/xml, */*' } }, 'feed');
      if (head.status === 206) {
        const text = await readBoundedText(head.body, HEAD_BYTES * 2).catch(() => ({ ok: false }));
        build = text.ok ? feedBuild(text.text) : null;
        if (build && build === meta.feed_build) {
          return { unchanged: true };
        }
      } else if (head.ok) {
        resp = head; // no Range support: this is the whole feed
      } else {
        await head.body?.cancel().catch(() => {});
        throw new SyncError(`feed: the store answered HTTP ${head.status}`);
      }
    }
    if (!resp) {
      resp = await request(url, { headers: { Accept: 'application/xml, text/xml, */*' } }, 'feed', feedTimeoutMs);
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new SyncError(`feed: the store answered HTTP ${resp.status}`);
      }
    }
    const offers = [];
    let invalid = 0;
    let parsed;
    try {
      parsed = await readFeed(resp.body, (xml) => {
        const offer = toOffer(parseItem(xml));
        if (offer) {
          offers.push(offer);
        } else {
          invalid++;
        }
      });
    } catch (error) {
      throw new SyncError(`feed: ${error instanceof FeedError ? error.message : 'unreadable'}`);
    }
    build = feedBuild(parsed.head) ?? build;
    if (!offers.length && !invalid && !/<(rss|feed|channel)\b/i.test(parsed.head)) {
      throw new SyncError('feed: not an RSS or Atom product feed');
    }

    const warnings = [];
    let categories;
    try {
      categories = await fetchCategories();
    } catch (error) {
      // The feed is what matters; keep the previous category tree when the store's PHP is busy.
      const previous = ((await db.prepare('SELECT item FROM categories').all()).results ?? []).map((r) => JSON.parse(r.item));
      categories = previous;
      warnings.push(`category tree not refreshed (${error.message}); the previous one is used`);
    }
    const { records, unmatchedCategories } = buildRecords(offers, cfg, categoryIndex(categories));
    if (invalid) {
      warnings.push(`${invalid} feed item(s) skipped: no numeric id / item_group_id, title or price`);
    }
    if (unmatchedCategories) {
      warnings.push(`${unmatchedCategories} product(s) without a matching store category`);
    }
    if (!parsed.complete) {
      warnings.push('the feed was cut off before its end');
    }
    const buildTime = build ? Date.parse(build) : NaN;
    return {
      records,
      categories,
      complete: parsed.complete && invalid === 0,
      dataAsOf: Number.isFinite(buildTime) && buildTime <= now() + 5 * 60_000 ? buildTime : now(),
      meta: { feed_build: build ?? '' },
      info: { offers: offers.length + invalid },
      warnings,
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // Store API source
  // -------------------------------------------------------------------------------------------------------
  async function crawl(query, fields) {
    const items = [];
    let total = null;
    let lastTotal = null;
    for (let page = 1; ; page++) {
      const r = await getJson(`/products?${query}&per_page=${cfg.catalog.mirror.pageSize}&page=${page}&_fields=${fields}`);
      if (!Array.isArray(r.data) || !r.data.every((p) => p && Number.isInteger(p.id))) {
        throw new SyncError('/products: expected a list of products with numeric ids');
      }
      if (page === 1) {
        total = r.total;
      }
      lastTotal = r.total;
      items.push(...r.data);
      if (items.length > MAX_PRODUCTS) {
        throw new SyncError(`more than ${MAX_PRODUCTS} products: too large for the catalog mirror`);
      }
      if (r.data.length < cfg.catalog.mirror.pageSize || (r.pages !== null && page >= r.pages)) {
        break;
      }
    }
    return { items, total, stable: total !== null && total === lastTotal };
  }

  async function readStoreApiSource() {
    // 1. Products, most popular first.
    const main = await crawl('orderby=popularity&order=desc', PRODUCT_FIELDS);
    const seen = new Map();
    for (const raw of main.items) {
      if (!seen.has(raw.id)) {
        seen.set(raw.id, raw);
      }
    }
    const allIds = new Set(seen.keys());

    // 2. Visibility. Hidden products are excluded from both; others only when the totals say so.
    const hiddenIds = new Set((await crawl('catalog_visibility=hidden&orderby=popularity&order=desc', 'id')).items.map((p) => p.id));
    const visibleIds = async (visibility) => {
      const r = await getJson(`/products?catalog_visibility=${visibility}&orderby=popularity&order=desc&per_page=1&_fields=id`);
      if (r.total !== null && main.total !== null && main.total - r.total === hiddenIds.size) {
        return new Set([...allIds].filter((id) => !hiddenIds.has(id)));
      }
      return new Set((await crawl(`catalog_visibility=${visibility}&orderby=popularity&order=desc`, 'id')).items.map((p) => p.id));
    };
    const inCatalog = await visibleIds('catalog');
    const inSearch = await visibleIds('search');

    // 3. Newest products (WooCommerce's date order); the rest falls back to newest ID first.
    const newest = await getJson(`/products?orderby=date&order=desc&per_page=${cfg.catalog.mirror.pageSize}&page=1&_fields=id`);
    const dateRank = new Map((Array.isArray(newest.data) ? newest.data : []).filter((p) => p && Number.isInteger(p.id)).map((p, i) => [p.id, i]));

    // 4. Categories.
    const categories = await fetchCategories();

    const records = [];
    const invalidIds = [];
    let rank = 0;
    for (const raw of seen.values()) {
      let detail;
      try {
        detail = formatFull(raw, cfg);
      } catch {
        invalidIds.push(raw.id);
        continue;
      }
      const { description: _d, attributes: _a, images: _i, ...summary } = detail;
      const prices = raw.prices && typeof raw.prices === 'object' ? raw.prices : {};
      records.push({
        id: raw.id,
        slug: summary.slug,
        skus: summary.sku ? [summary.sku] : [],
        offerIds: [],
        searchText: fold(`${summary.name} ${summary.sku ?? ''}`),
        nameSort: fold(summary.name),
        categoryIds: summary.categories.map((c) => c.id),
        priceMin: minor(prices.price_range?.min_amount ?? prices.price),
        priceMax: minor(prices.price_range?.max_amount ?? prices.price),
        onSale: summary.on_sale,
        stockStatus: raw.is_on_backorder ? 'onbackorder' : summary.in_stock ? 'instock' : 'outofstock',
        purchasable: summary.purchasable,
        inCatalog: inCatalog.has(raw.id),
        inSearch: inSearch.has(raw.id),
        popularityRank: rank++,
        dateRank: dateRank.has(raw.id) ? dateRank.get(raw.id) : null,
        summary,
        detail,
      });
    }
    const warnings = [];
    const complete = main.stable && seen.size === main.total;
    if (!complete) {
      warnings.push(`incomplete crawl (store counted ${main.total ?? '?'} products, read ${seen.size})`);
    }
    if (invalidIds.length) {
      warnings.push(`${invalidIds.length} malformed product(s) skipped (${invalidIds.slice(0, 10).join(', ')})`);
    }
    return { records, categories, complete: complete && invalidIds.length === 0, keepIds: invalidIds, dataAsOf: now(), meta: {}, info: {}, warnings };
  }

  // -------------------------------------------------------------------------------------------------------
  // Common: diff, guard, write
  // -------------------------------------------------------------------------------------------------------
  try {
    await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
    leased = await acquireLease(db, lease, started);
    if (!leased) {
      return { ok: false, skipped: true, reason: 'another sync is running' };
    }
    const meta = await readMeta(db);
    const source = cfg.catalog.source === 'feed' ? await readFeedSource(meta) : await readStoreApiSource();
    if (source.unchanged) {
      const summary = { ok: true, unchanged: true, source: cfg.catalog.source, requests: stats.requests, ms: now() - started };
      await db.batch([metaStatement(db, { checked_at: String(now()), last_attempt_at: String(now()), last_error: '' })]);
      return summary;
    }

    const rows = [];
    const details = [];
    const categoryCounts = countByCategory(source.records, source.categories, cfg.catalog.hideUnpurchasable);
    for (const r of source.records) {
      const row = {
        id: r.id,
        slug: r.slug,
        skus: JSON.stringify(r.skus),
        offer_ids: JSON.stringify(r.offerIds),
        search_text: r.searchText,
        name_sort: r.nameSort,
        category_ids: JSON.stringify(r.categoryIds),
        price_min: r.priceMin,
        price_max: r.priceMax,
        on_sale: r.onSale ? 1 : 0,
        stock_status: r.stockStatus,
        purchasable: r.purchasable ? 1 : 0,
        in_catalog: r.inCatalog ? 1 : 0,
        in_search: r.inSearch ? 1 : 0,
        popularity_rank: r.popularityRank,
        date_rank: r.dateRank,
        summary: JSON.stringify(r.summary),
      };
      row.hash = await sha1(JSON.stringify(row));
      rows.push(row);
      const text = JSON.stringify(r.detail);
      details.push({ id: r.id, detail: text, hash: await sha1(text) });
    }
    const categories = source.categories.map((item) => {
      const counted = { ...item, count: categoryCounts.get(item.id) ?? 0 };
      return { id: item.id, parent: item.parent, slug: item.slug, name_sort: fold(item.name), search_text: fold(`${item.name} ${item.slug}`), count: counted.count, item: JSON.stringify(counted) };
    });
    const categoriesHash = await sha1(JSON.stringify(categories));

    const previous = new Map(((await db.prepare('SELECT id, hash FROM products').all()).results ?? []).map((r) => [r.id, r.hash]));
    const previousDetails = new Map(((await db.prepare('SELECT id, hash FROM product_details').all()).results ?? []).map((r) => [r.id, r.hash]));
    const changed = rows.filter((r) => previous.get(r.id) !== r.hash);
    const changedDetails = details.filter((d) => previousDetails.get(d.id) !== d.hash);

    // Deletions: only after a complete read, and a large shrink only when the next sync confirms it.
    const keepIds = new Set([...rows.map((r) => r.id), ...(source.keepIds ?? [])]);
    const warnings = [...source.warnings];
    let sweep = source.complete;
    let pendingShrink = '';
    if (!sweep) {
      warnings.push('no products removed (incomplete or partly malformed data)');
    }
    if (sweep && previous.size > 0 && keepIds.size < previous.size * (1 - cfg.catalog.mirror.maxShrinkPercent / 100)) {
      if (meta.pending_shrink === String(keepIds.size)) {
        warnings.push(`catalog shrank from ${previous.size} to ${keepIds.size} products (confirmed by two syncs)`);
      } else {
        sweep = false;
        pendingShrink = String(keepIds.size);
        warnings.push(`catalog shrank from ${previous.size} to ${keepIds.size} products; removals wait for the next sync to confirm`);
      }
    }
    const removed = sweep ? [...previous.keys()].filter((id) => !keepIds.has(id)).length : 0;
    const productCount = sweep ? keepIds.size : new Set([...previous.keys(), ...keepIds]).size;

    // Writes: upserts in small batches, then deletions, categories and the data time in one last batch.
    const statements = [
      ...chunkJson(changed).map((json) => db.prepare(upsertSql('products', PRODUCT_COLUMNS)).bind(json)),
      ...chunkJson(changedDetails).map((json) => db.prepare(upsertSql('product_details', DETAIL_COLUMNS)).bind(json)),
    ];
    for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
      await db.batch(statements.slice(i, i + STATEMENTS_PER_BATCH));
    }
    const finish = [];
    if (sweep) {
      const keep = JSON.stringify([...keepIds]);
      finish.push(db.prepare('DELETE FROM products WHERE id NOT IN (SELECT value FROM json_each(?1))').bind(keep));
      finish.push(db.prepare('DELETE FROM product_details WHERE id NOT IN (SELECT value FROM json_each(?1))').bind(keep));
    }
    if (meta.categories_hash !== categoriesHash) {
      finish.push(db.prepare('DELETE FROM categories'));
      for (const json of chunkJson(categories)) {
        finish.push(db.prepare(upsertSql('categories', CATEGORY_COLUMNS)).bind(json));
      }
    }
    const finishedAt = now();
    const summary = {
      ok: true,
      source: cfg.catalog.source,
      data_as_of: new Date(source.dataAsOf).toISOString(),
      products: productCount,
      ...source.info,
      changed: changed.length,
      details_changed: changedDetails.length,
      removed,
      categories: categories.length,
      categories_changed: meta.categories_hash !== categoriesHash,
      requests: stats.requests,
      ms: finishedAt - started,
      ...(warnings.length ? { warnings } : {}),
    };
    finish.push(
      metaStatement(db, {
        ...source.meta,
        data_as_of: String(source.dataAsOf),
        products: String(productCount),
        categories_hash: categoriesHash,
        pending_shrink: pendingShrink,
        checked_at: String(finishedAt),
        last_attempt_at: String(finishedAt),
        last_error: '',
        last_result: JSON.stringify(summary),
      }),
    );
    await db.batch(finish);
    return summary;
  } catch (error) {
    const message = error instanceof SyncError ? error.message : `internal error: ${String(error?.message ?? error).slice(0, 200)}`;
    try {
      await db.batch([metaStatement(db, { last_attempt_at: String(now()), last_error: message })]);
    } catch {
      // the database itself failed; the log line still reports it
    }
    return { ok: false, source: cfg.catalog.source, error: message, requests: stats.requests, ms: now() - started };
  } finally {
    if (leased) {
      await db
        .prepare("DELETE FROM sync_meta WHERE key = 'lease' AND value = ?1")
        .bind(lease)
        .run()
        .catch(() => {});
    }
  }
}

/**
 * Products per category, subcategories included, counting what browsing shows: catalog-visible products
 * (purchasable ones only with hideUnpurchasable).
 */
export function countByCategory(records, categories, hideUnpurchasable) {
  const parent = new Map(categories.map((c) => [c.id, c.parent]));
  const members = new Map();
  for (const r of records) {
    if (!r.inCatalog || (hideUnpurchasable && !r.purchasable)) {
      continue;
    }
    const ancestors = new Set();
    for (const id of r.categoryIds) {
      for (let node = id; node && !ancestors.has(node); node = parent.get(node)) {
        ancestors.add(node);
      }
    }
    for (const id of ancestors) {
      members.set(id, (members.get(id) ?? 0) + 1);
    }
  }
  return members;
}

function metaStatement(db, values) {
  return db
    .prepare("INSERT INTO sync_meta (key, value) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1) WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(Object.entries(values)));
}

async function readMeta(db) {
  const { results } = await db.prepare('SELECT key, value FROM sync_meta').all();
  return Object.fromEntries((results ?? []).map((r) => [r.key, r.value]));
}

/** Takes the lease ("<until ms>|<owner>") when it is free or expired. */
async function acquireLease(db, lease, at) {
  const r = await db
    .prepare(
      "INSERT INTO sync_meta (key, value) VALUES ('lease', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(substr(sync_meta.value, 1, instr(sync_meta.value, '|') - 1) AS INTEGER) < ?2",
    )
    .bind(lease, at)
    .run();
  return (r?.meta?.changes ?? 0) > 0;
}
