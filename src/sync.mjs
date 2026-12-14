/**
 * The scheduled catalog sync: product feed (default) or Store API crawl → D1 (see src/mirror.mjs).
 *
 * The store's load does not depend on agent traffic any more: the tools only read D1.
 *
 * Feed source (catalog.source 'feed', src/feed.mjs), every `syncMinutes`:
 *  1. one Range request for the first 8 KB of the feed (with the last ETag / Last-Modified): same build as
 *     the published one → done; a server that ignores Range sends the whole feed, which is then cancelled
 *     after its first few KB when the build is the same;
 *  2. otherwise the whole feed (a static file, typically gzip-compressed), parsed as it streams in;
 *  3. one light Store API request for the category tree (no products are rendered by PHP).
 * A sale that starts or ends (g:sale_price_effective_date) forces a re-read at that moment.
 *
 * Store API source (catalog.source 'store-api'), about N / pageSize + 4 requests per sync, one after another.
 *
 * A snapshot is published atomically or not at all:
 *  - It is rejected (nothing changes, data_as_of stays) when the read is incomplete: a feed cut off before
 *    its end or with an unclosed item, more than 1 % invalid items (at least one is tolerated), a Store API
 *    crawl whose total changed, any failed request, or the 8-minute budget. The feed's build is not recorded
 *    then, so the next run reads it again.
 *  - Products are built one at a time; an unchanged product leaves only its ID behind, a changed one goes
 *    straight to the staging tables. Memory therefore holds the compact offers and one write chunk, not the
 *    whole catalog several times over.
 *  - One D1 batch (a transaction) then copies the staged rows into the live tables, records price changes
 *    and first appearances (computed in SQL), removes deleted products and sets data_as_of.
 *  - Every write of a run – staging, publishing, bookkeeping – checks that the run still holds its lease, so
 *    a run that lost it changes nothing.
 *  - A product with an invalid item in this read keeps its whole previous version.
 *  - A catalog that shrinks by more than maxShrinkPercent is applied only when the next run sees the same
 *    set of products (count and checksum).
 * Requests never follow redirects, and the optional SYNC_KEY header is sent to the shop's own origin only.
 */
import { buildRecord, categoryIndex, combineStock, FeedError, feedBuild, groupOffers, HEAD_BYTES, parseItem, peekFeedBuild, readFeed, toOffer } from './feed.mjs';
import { CATEGORY_COLUMNS, DETAIL_COLUMNS, ensureSchema, fold, insertSql, PRODUCT_COLUMNS, VARIANT_COLUMNS } from './mirror.mjs';
import { syncEmbeddings } from './semantic.mjs';
import { numberHeader, readBoundedText, storeApiUrl } from './store-api.mjs';
import { CATEGORY_FIELDS, DETAIL_FIELDS, expectCategoryList, formatCategory, formatFull } from './tools.mjs';

export const SYNC_TIMEOUT_MS = 30_000;
export const FEED_TIMEOUT_MS = 120_000;
export const SYNC_PAUSE_MS = 500;
export const SYNC_MAX_BYTES = 16 * 1024 * 1024;
export const SYNC_DEADLINE_MS = 8 * 60_000;
export const SYNC_HEADER = 'X-MCP-Edge-Sync';
export const MAX_INVALID_SHARE = 0.01;
const LEASE_MS = 15 * 60_000;
const MAX_PRODUCTS = 50_000;
const CHUNK_BYTES = 400 * 1024;
const HISTORY_DAYS = 180;
const PRODUCT_FIELDS = [...DETAIL_FIELDS, 'is_on_backorder'].join(',');

export class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SyncError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function sha1(text) {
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

const FENCE = "EXISTS (SELECT 1 FROM sync_meta WHERE key = 'lease' AND value = ?L)";
const fenced = (sql, leaseIndex) => sql.replaceAll('?L', `?${leaseIndex}`);
const STAGE_TABLES = ['stage_products', 'stage_details', 'stage_variants', 'stage_categories'];

/**
 * Buffers staged rows per table and writes them in chunks of at most CHUNK_BYTES, each write fenced by
 * the lease (a run that lost its lease stages nothing).
 */
function createStager(db, lease) {
  const pending = new Map();
  async function flush(table) {
    const entry = pending.get(table);
    if (!entry?.parts.length) {
      return;
    }
    const json = `[${entry.parts.join(',')}]`;
    entry.parts = [];
    entry.size = 2;
    await db.batch([db.prepare(fenced(`${insertSql(table, entry.columns)} WHERE ${FENCE}`, 2)).bind(json, lease)]);
  }
  return {
    async add(table, columns, json) {
      let entry = pending.get(table);
      if (!entry) {
        entry = { columns, parts: [], size: 2 };
        pending.set(table, entry);
      }
      if (entry.parts.length && entry.size + json.length + 1 > CHUNK_BYTES) {
        await flush(table);
      }
      entry.parts.push(json);
      entry.size += json.length + 1;
    },
    async flushAll() {
      for (const table of pending.keys()) {
        await flush(table);
      }
    },
  };
}

/** The products row of a record (JSON without its hash) and its variant rows (JSON each). */
async function serialize(r, model) {
  const row = {
    id: r.id,
    slug: r.slug,
    skus: JSON.stringify(r.skus),
    offer_ids: JSON.stringify(r.offerIds),
    base_text: r.baseText,
    name_sort: r.nameSort,
    category_ids: JSON.stringify(r.categoryIds),
    google_category: r.googleCategory ?? null,
    price_min: r.priceMin,
    price_max: r.priceMax,
    on_sale: r.onSale ? 1 : 0,
    stock_status: r.stockStatus,
    purchasable: r.purchasable ? 1 : 0,
    in_catalog: r.inCatalog ? 1 : 0,
    in_search: r.inSearch ? 1 : 0,
    popularity_rank: r.popularityRank,
    date_rank: r.dateRank,
    embed_text: r.embedText,
    embed_hash: await sha1(`${model}\n${r.embedText}`), // a new model re-embeds everything
    summary: JSON.stringify(r.summary),
  };
  const variants = r.variants.map((v, position) =>
    JSON.stringify({
      product_id: r.id,
      variant_id: v.id,
      title: v.title,
      text: v.text,
      color: v.color,
      size: v.size,
      material: v.material,
      attrs: JSON.stringify(v.attributes ?? {}),
      price_min: v.priceMin,
      price_max: v.priceMax,
      regular: v.regularMinor ?? null,
      on_sale: v.onSale ? 1 : 0,
      stock_status: v.stockStatus,
      sku: v.sku ?? null,
      codes: JSON.stringify(v.codes ?? (v.sku ? [v.sku] : [])),
      url: v.url ?? null,
      image: v.image ?? null,
      position,
    }),
  );
  return { rowJson: JSON.stringify(row), detailJson: JSON.stringify(r.detail), variants };
}

/** Adds one record to the per-category counts (catalog-visible products, subcategories included). */
function countRecord(counts, r, parentOf, hideUnpurchasable) {
  if (!r.inCatalog || (hideUnpurchasable && !r.purchasable)) {
    return;
  }
  const ancestors = new Set();
  for (const id of r.categoryIds) {
    for (let node = id; node && !ancestors.has(node); node = parentOf.get(node)) {
      ancestors.add(node);
    }
  }
  for (const id of ancestors) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
}

/**
 * Products per category, subcategories included, counting what browsing shows: catalog-visible products
 * (purchasable ones only with hideUnpurchasable).
 */
export function countByCategory(records, categories, hideUnpurchasable) {
  const parentOf = new Map(categories.map((c) => [c.id, c.parent]));
  const counts = new Map();
  for (const r of records) {
    countRecord(counts, r, parentOf, hideUnpurchasable);
  }
  return counts;
}

/**
 * @param {object} o
 * @param {object} o.cfg       normalized config (catalog.source 'feed' or 'store-api')
 * @param {object} o.db        D1 database
 * @param {object} [o.env]     Worker env (SYNC_KEY; AI / Vectorize bindings for semantic search)
 * @param {Function} o.fetch
 * @param {object} [o.semantic] createSemantic() result when catalog.semantic is enabled
 * @returns {Promise<object>}  a summary for the log; never throws
 */
export async function syncCatalog({
  cfg,
  db,
  env = {},
  fetch: fetchImpl,
  semantic = null,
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
  const keyOrigin = new URL(cfg.siteUrl).origin;

  /** One request to the store, after a pause, within the time budget; redirects are refused. */
  async function request(url, init, label, timeout = timeoutMs) {
    if (now() - started > deadlineMs) {
      throw new SyncError(`the sync ran out of time after ${stats.requests} requests`);
    }
    if (stats.requests > 0 && pauseMs > 0) {
      await sleep(pauseMs);
    }
    stats.requests++;
    const headers = { 'User-Agent': cfg.server.userAgent, ...init.headers };
    if (env.SYNC_KEY && new URL(url).origin === keyOrigin) {
      headers[SYNC_HEADER] = env.SYNC_KEY; // the WAF skip key goes to the shop's own origin only
    }
    let resp;
    try {
      resp = await fetchImpl(url, { method: 'GET', ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new SyncError(timedOut ? `${label}: no answer within ${timeout / 1000} s` : `${label}: the store could not be reached`);
    }
    if (resp.status >= 300 && resp.status < 400 && resp.status !== 304) {
      await resp.body?.cancel().catch(() => {});
      throw new SyncError(`${label}: redirected (HTTP ${resp.status}${resp.headers.get('Location') ? ` to ${resp.headers.get('Location')}` : ''}); redirects are not followed, update the URL`);
    }
    return resp;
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

  async function fetchCategories() {
    const cats = await getJson(`/products/categories?hide_empty=false&_fields=${CATEGORY_FIELDS.join(',')}`);
    const problem = expectCategoryList(cats.data);
    if (problem) {
      throw new SyncError(`/products/categories: ${problem}`);
    }
    return cats.data.map((c) => formatCategory(c, cfg));
  }

  // More than 1 % (at least one item tolerated, for small catalogs) means the read is not trustworthy.
  const tooManyInvalid = (invalid, total) => invalid > Math.max(1, Math.floor(total * MAX_INVALID_SHARE));

  // -------------------------------------------------------------------------------------------------------
  // Feed source
  // -------------------------------------------------------------------------------------------------------
  async function readFeedSource(meta) {
    const url = cfg.catalog.feedUrl;
    const priceChangeDue = Number(meta.next_price_change_at) > 0 && now() >= Number(meta.next_price_change_at);
    const force = !meta.data_as_of || Boolean(meta.pending_shrink) || priceChangeDue;
    let resp = null;
    let build = null;
    if (!force) {
      const conditional = {
        ...(meta.feed_etag ? { 'If-None-Match': meta.feed_etag } : {}),
        ...(meta.feed_last_modified ? { 'If-Modified-Since': meta.feed_last_modified } : {}),
      };
      const head = await request(url, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}`, Accept: 'application/xml, text/xml, */*', ...conditional } }, 'feed');
      if (head.status === 304) {
        return { unchanged: true };
      }
      if (head.status === 206) {
        const text = await readBoundedText(head.body, HEAD_BYTES * 2).catch(() => ({ ok: false }));
        build = text.ok ? feedBuild(text.text) : null;
        if (build && build === meta.feed_build) {
          return { unchanged: true };
        }
      } else if (head.ok) {
        // Range ignored (some servers do so while they serve a compressed copy): this is the whole feed. Its
        // first few KB decide; an unchanged build is not downloaded any further.
        const peek = await peekFeedBuild(head.body).catch(() => null);
        if (peek?.build && peek.build === meta.feed_build) {
          await peek.body.cancel().catch(() => {});
          return { unchanged: true };
        }
        if (peek) {
          build = peek.build;
          resp = new Response(peek.body, { status: head.status, statusText: head.statusText, headers: head.headers });
        }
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
    const invalid = [];
    let parsed;
    try {
      parsed = await readFeed(resp.body, (xml, prefix) => {
        const r = toOffer(parseItem(xml, prefix), cfg, now());
        if (r.offer) {
          offers.push(r.offer);
        } else {
          invalid.push({ invalid: r.invalid, group: r.group });
        }
      });
    } catch (error) {
      throw new SyncError(`feed: ${error instanceof FeedError ? error.message : 'unreadable'}; nothing published`);
    }
    if (!parsed.complete) {
      throw new SyncError('feed: the document was cut off before its end; nothing published');
    }
    if (!offers.length && !invalid.length && !/<(rss|feed|channel)\b/i.test(parsed.head)) {
      throw new SyncError('feed: not an RSS or Atom product feed');
    }
    const total = offers.length + invalid.length;
    const reasons = [...new Set(invalid.map((r) => r.invalid))].slice(0, 3).join('; ');
    if (tooManyInvalid(invalid.length, total)) {
      throw new SyncError(`feed: ${invalid.length} of ${total} items are invalid (${reasons}); nothing published`);
    }
    build = feedBuild(parsed.head) ?? build;

    const warnings = [];
    let categories;
    try {
      categories = await fetchCategories();
    } catch (error) {
      categories = ((await db.prepare('SELECT item FROM categories').all()).results ?? []).map((r) => JSON.parse(r.item));
      warnings.push(`category tree not refreshed (${error.message}); the previous one is used`);
    }
    // A product with any invalid item keeps its whole previous version (no half-updated variant lists).
    const badGroups = new Set(invalid.map((r) => r.group).filter((g) => g !== null));
    if (invalid.length) {
      warnings.push(`${invalid.length} invalid feed item(s) skipped (${reasons}); their products keep their previous version`);
    }
    const { groups, nextPriceChange } = groupOffers(offers);
    offers.length = 0; // the groups hold the offers now; each is released once its product is built
    const index = categoryIndex(categories);
    const buildTime = build ? Date.parse(build) : NaN;
    return {
      *records() {
        for (const [id, list] of groups) {
          groups.delete(id);
          if (!badGroups.has(id)) {
            yield buildRecord(id, list, cfg, index);
          }
        }
      },
      categories,
      keepIds: [...badGroups],
      dataAsOf: Number.isFinite(buildTime) && buildTime <= now() + 5 * 60_000 ? buildTime : now(),
      meta: {
        feed_build: build ?? '',
        feed_etag: resp.headers.get('ETag') ?? '',
        feed_last_modified: resp.headers.get('Last-Modified') ?? '',
        next_price_change_at: nextPriceChange ? String(nextPriceChange) : '',
      },
      info: { offers: total, invalid_items: invalid.length },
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
    const main = await crawl('orderby=popularity&order=desc', PRODUCT_FIELDS);
    const seen = new Map();
    for (const raw of main.items) {
      if (!seen.has(raw.id)) {
        seen.set(raw.id, raw);
      }
    }
    if (!main.stable || seen.size !== main.total) {
      throw new SyncError(`incomplete crawl (the store counted ${main.total ?? '?'} products, ${seen.size} were read); nothing published`);
    }
    const allIds = new Set(seen.keys());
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
    const newest = await getJson(`/products?orderby=date&order=desc&per_page=${cfg.catalog.mirror.pageSize}&page=1&_fields=id`);
    const dateRank = new Map((Array.isArray(newest.data) ? newest.data : []).filter((p) => p && Number.isInteger(p.id)).map((p, i) => [p.id, i]));
    const categories = await fetchCategories();
    const index = categoryIndex(categories);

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
      const { description: _d, attributes, images: _i, ...summary } = detail;
      const prices = raw.prices && typeof raw.prices === 'object' ? raw.prices : {};
      const stock = combineStock([summary.stock_status]);
      const priceMin = minor(prices.price_range?.min_amount ?? prices.price);
      const priceMax = minor(prices.price_range?.max_amount ?? prices.price);
      const terms = attributes.flatMap((a) => a.terms);
      records.push({
        id: raw.id,
        slug: summary.slug,
        skus: summary.sku ? [summary.sku] : [],
        offerIds: [],
        baseText: fold(summary.name),
        nameSort: fold(summary.name),
        categoryIds: summary.categories.map((c) => c.id),
        googleCategory: null,
        priceMin,
        priceMax,
        onSale: summary.on_sale,
        stockStatus: stock,
        purchasable: summary.purchasable,
        inCatalog: inCatalog.has(raw.id),
        inSearch: inSearch.has(raw.id),
        popularityRank: rank++,
        dateRank: dateRank.has(raw.id) ? dateRank.get(raw.id) : null,
        // One row stands for the whole product: the Store API listing has no per-variant prices.
        variants: [
          {
            id: raw.id,
            title: summary.name,
            text: fold([summary.name, summary.sku ?? '', ...terms].join(' ')),
            color: '',
            size: '',
            material: '',
            attributes: {},
            priceMin,
            priceMax,
            regularMinor: minor(prices.regular_price),
            onSale: summary.on_sale,
            stockStatus: stock,
            sku: summary.sku,
            codes: summary.sku ? [summary.sku] : [],
            url: summary.url,
            image: summary.image,
          },
        ],
        embedText: [summary.name, summary.categories.map((c) => index.path(c.id) || c.name).join('; '), ...attributes.map((a) => `${a.name}: ${a.terms.slice(0, 12).join(', ')}`), detail.description.slice(0, 400)].filter(Boolean).join('\n'),
        summary,
        detail,
      });
    }
    if (tooManyInvalid(invalidIds.length, seen.size)) {
      throw new SyncError(`${invalidIds.length} of ${seen.size} products are malformed; nothing published`);
    }
    return {
      records: () => records,
      categories,
      keepIds: invalidIds,
      dataAsOf: now(),
      meta: {},
      info: { invalid_items: invalidIds.length },
      warnings: invalidIds.length ? [`${invalidIds.length} malformed product(s) skipped (${invalidIds.slice(0, 10).join(', ')}); they keep their previous version`] : [],
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // Common: build one product at a time, stage the changed ones, publish atomically
  // -------------------------------------------------------------------------------------------------------
  try {
    await ensureSchema(db);
    leased = await acquireLease(db, lease, started);
    if (!leased) {
      return { ok: false, skipped: true, reason: 'another sync is running' };
    }
    const meta = await readMeta(db);
    const snapshot = cfg.catalog.source === 'feed' ? await readFeedSource(meta) : await readStoreApiSource();
    if (snapshot.unchanged) {
      const embeddings = semantic ? await syncEmbeddings({ db, env, semantic, now, limit: semantic.perSync }) : undefined;
      await db.batch([metaStatement(db, { checked_at: String(now()), last_attempt_at: String(now()), last_error: '', consecutive_failures: '0' }, lease)]);
      return { ok: true, unchanged: true, source: cfg.catalog.source, requests: stats.requests, ms: now() - started, ...(embeddings ? { embeddings } : {}) };
    }

    const previous = new Map(((await db.prepare('SELECT id, hash FROM products').all()).results ?? []).map((r) => [r.id, r.hash]));
    const baseline = ((await db.prepare('SELECT COUNT(*) AS n FROM product_history').first('n')) ?? 0) === 0;
    await db.batch(STAGE_TABLES.map((t) => db.prepare(fenced(`DELETE FROM ${t} WHERE ${FENCE}`, 1)).bind(lease)));
    const stager = createStager(db, lease);
    const parentOf = new Map(snapshot.categories.map((c) => [c.id, c.parent]));
    const counts = new Map();
    const present = new Set();
    let changed = 0;
    let unmatched = 0;
    for (const r of snapshot.records()) {
      present.add(r.id);
      if (!r.categoryIds.length) {
        unmatched++;
      }
      countRecord(counts, r, parentOf, cfg.catalog.hideUnpurchasable);
      const { rowJson, detailJson, variants } = await serialize(r, cfg.semantic.model);
      const hash = await sha1(`${rowJson}\u0001${detailJson}\u0001${variants.join(',')}`);
      if (previous.get(r.id) === hash) {
        continue; // unchanged: only its ID stays in memory
      }
      changed++;
      await stager.add('stage_products', PRODUCT_COLUMNS, `${rowJson.slice(0, -1)},"hash":"${hash}"}`);
      await stager.add('stage_details', DETAIL_COLUMNS, JSON.stringify({ id: r.id, detail: detailJson }));
      for (const v of variants) {
        await stager.add('stage_variants', VARIANT_COLUMNS, v);
      }
    }
    const categories = snapshot.categories.map((item) => {
      const counted = { ...item, count: counts.get(item.id) ?? 0 };
      return { id: item.id, parent: item.parent, slug: item.slug, name_sort: fold(item.name), search_text: fold(`${item.name} ${item.slug}`), count: counted.count, item: JSON.stringify(counted) };
    });
    const categoriesHash = await sha1(JSON.stringify(categories));
    const categoriesChanged = meta.categories_hash !== categoriesHash;
    if (categoriesChanged) {
      for (const c of categories) {
        await stager.add('stage_categories', CATEGORY_COLUMNS, JSON.stringify(c));
      }
    }
    await stager.flushAll();

    const warnings = [...snapshot.warnings];
    if (unmatched) {
      warnings.push(`${unmatched} product(s) without a matching store category`);
    }
    // Deletions: a large shrink waits for the next run to see the same set of products.
    const keepIds = new Set([...present, ...snapshot.keepIds.filter((id) => previous.has(id))]);
    let sweep = true;
    let pendingShrink = '';
    if (previous.size > 0 && keepIds.size < previous.size * (1 - cfg.catalog.mirror.maxShrinkPercent / 100)) {
      const fingerprint = `${keepIds.size}:${await sha1(JSON.stringify([...keepIds].sort((a, b) => a - b)))}`;
      if (meta.pending_shrink === fingerprint) {
        warnings.push(`catalog shrank from ${previous.size} to ${keepIds.size} products (confirmed by two syncs)`);
      } else {
        sweep = false;
        pendingShrink = fingerprint;
        warnings.push(`catalog shrank from ${previous.size} to ${keepIds.size} products; removals wait for the next sync to confirm`);
      }
    }
    const removed = sweep ? [...previous.keys()].filter((id) => !keepIds.has(id)).length : 0;
    const productCount = sweep ? keepIds.size : new Set([...previous.keys(), ...keepIds]).size;

    // Publish in one transaction, every statement fenced by the lease.
    const finishedAt = now();
    const productUpdates = PRODUCT_COLUMNS.filter((c) => c !== 'id')
      .map((c) => `${c} = excluded.${c}`)
      .join(', ');
    const variantList = VARIANT_COLUMNS.join(', ');
    const keep = JSON.stringify([...keepIds]);
    const summary = {
      ok: true,
      source: cfg.catalog.source,
      data_as_of: new Date(snapshot.dataAsOf).toISOString(),
      products: productCount,
      ...snapshot.info,
      changed,
      removed,
      price_changes: 0,
      categories: categories.length,
      categories_changed: categoriesChanged,
      requests: stats.requests,
      ...(warnings.length ? { warnings } : {}),
    };
    const history = db
      .prepare(
        fenced(
          `INSERT INTO price_history (product_id, variant_id, old_price, new_price, changed_at) SELECT s.product_id, s.variant_id, v.price_min, s.price_min, ?2 FROM stage_variants AS s JOIN product_variants AS v ON v.product_id = s.product_id AND v.variant_id = s.variant_id WHERE v.price_min IS NOT NULL AND s.price_min IS NOT NULL AND v.price_min != s.price_min AND ${FENCE}`,
          1,
        ),
      )
      .bind(lease, snapshot.dataAsOf);
    const metaWrite = (values) => metaStatement(db, values, lease);
    const publish = [
      history, // before the variants are replaced: old price vs new price, in SQL
      db.prepare(fenced(`INSERT INTO products (${PRODUCT_COLUMNS.join(', ')}) SELECT ${PRODUCT_COLUMNS.join(', ')} FROM stage_products WHERE ${FENCE} ON CONFLICT(id) DO UPDATE SET ${productUpdates}`, 1)).bind(lease),
      db.prepare(fenced(`INSERT INTO product_details (id, detail) SELECT id, detail FROM stage_details WHERE ${FENCE} ON CONFLICT(id) DO UPDATE SET detail = excluded.detail`, 1)).bind(lease),
      // First appearance; the products of the very first copy are the baseline (NULL), not "new".
      db.prepare(fenced(`INSERT INTO product_history (product_id, first_seen_at) SELECT id, ?2 FROM stage_products WHERE ${FENCE} ON CONFLICT(product_id) DO NOTHING`, 1)).bind(lease, baseline ? null : snapshot.dataAsOf),
      db.prepare(fenced(`DELETE FROM product_variants WHERE product_id IN (SELECT id FROM stage_products) AND ${FENCE}`, 1)).bind(lease),
      db.prepare(fenced(`INSERT INTO product_variants (${variantList}) SELECT ${variantList} FROM stage_variants WHERE ${FENCE}`, 1)).bind(lease),
      db.prepare(fenced(`DELETE FROM price_history WHERE changed_at < ?1 AND ${FENCE}`, 2)).bind(finishedAt - HISTORY_DAYS * 86400e3, lease),
      ...(sweep
        ? [
            db.prepare(fenced(`DELETE FROM products WHERE id NOT IN (SELECT value FROM json_each(?1)) AND ${FENCE}`, 2)).bind(keep, lease),
            db.prepare(fenced(`DELETE FROM product_details WHERE id NOT IN (SELECT value FROM json_each(?1)) AND ${FENCE}`, 2)).bind(keep, lease),
            db.prepare(fenced(`DELETE FROM product_variants WHERE product_id NOT IN (SELECT value FROM json_each(?1)) AND ${FENCE}`, 2)).bind(keep, lease),
          ]
        : []),
      ...(categoriesChanged
        ? [
            db.prepare(fenced(`DELETE FROM categories WHERE ${FENCE}`, 1)).bind(lease),
            db.prepare(fenced(`INSERT INTO categories (${CATEGORY_COLUMNS.join(', ')}) SELECT ${CATEGORY_COLUMNS.join(', ')} FROM stage_categories WHERE ${FENCE}`, 1)).bind(lease),
          ]
        : []),
    ];
    const metaIndex = publish.length;
    publish.push(
      metaWrite({
        ...snapshot.meta,
        data_as_of: String(snapshot.dataAsOf),
        products: String(productCount),
        categories_hash: categoriesHash,
        pending_shrink: pendingShrink,
        published_at: String(finishedAt),
        checked_at: String(finishedAt),
        last_attempt_at: String(finishedAt),
        last_success_at: String(finishedAt),
        last_error: '',
        consecutive_failures: '0',
      }),
      ...STAGE_TABLES.map((t) => db.prepare(fenced(`DELETE FROM ${t} WHERE ${FENCE}`, 1)).bind(lease)),
    );
    const results = await db.batch(publish);
    if (!(results[metaIndex]?.meta?.changes > 0)) {
      throw new SyncError('the lease was lost before publishing; nothing published');
    }
    summary.price_changes = results[0]?.meta?.changes ?? 0;
    await db.batch([metaWrite({ last_result: JSON.stringify(summary) })]);
    const embeddings = semantic ? await syncEmbeddings({ db, env, semantic, now, limit: semantic.perSync }) : undefined;
    return { ...summary, ms: now() - started, ...(embeddings ? { embeddings } : {}) };
  } catch (error) {
    const message = error instanceof SyncError ? error.message : `internal error: ${String(error?.message ?? error).slice(0, 200)}`;
    if (leased) {
      try {
        // Fenced like every other write: a run that lost its lease does not overwrite the new owner's state.
        const failures = Number((await readMeta(db)).consecutive_failures ?? 0) + 1;
        await db.batch([metaStatement(db, { last_attempt_at: String(now()), last_error: message, consecutive_failures: String(failures) }, lease)]);
      } catch {
        // the database itself failed; the log line still reports it
      }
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

/** Upserts sync_meta values; with a lease, only while that lease is held (changes = 0 otherwise). */
function metaStatement(db, values, lease = null) {
  const guard = lease ? fenced(FENCE, 2) : 'true';
  const statement = db.prepare(`INSERT INTO sync_meta (key, value) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1) WHERE ${guard} ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const json = JSON.stringify(Object.entries(values));
  return lease ? statement.bind(json, lease) : statement.bind(json);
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
