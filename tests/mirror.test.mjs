/**
 * Catalog mirror (D1) built by the Store API crawl (catalog.source 'store-api'): the scheduled sync and the
 * tools reading the copy. D1 is node:sqlite (tests/d1.mjs), the store is the Store API double from
 * helpers.mjs. The feed source has its own tests (feed.test.mjs).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { normalizeConfig, syncCron } from '../src/config.mjs';
import { fold, searchTerms } from '../src/mirror.mjs';
import { createWorker, listRoutes } from '../src/worker.mjs';
import { createD1 } from './d1.mjs';
import { CATEGORIES, mockStore, product, SITE, STORE } from './helpers.mjs';

const T0 = Date.parse('2026-12-13T12:00:00Z');
const MIN = 60_000;

const variablePrices = { price: '99900', regular_price: '99900', sale_price: '99900', currency_code: 'EUR', currency_minor_unit: 2, price_range: { min_amount: '99900', max_amount: '199900' } };

export const MIRROR_CATEGORIES = [
  { id: 10, name: 'Furniture', slug: 'furniture', parent: 0, count: 0, permalink: `${SITE}/c/furniture/` },
  { id: 20, name: 'Sofas', slug: 'sofas', parent: 10, count: 4, permalink: `${SITE}/c/sofas/` },
  { id: 21, name: 'Tables &amp; Desks', slug: 'tables', parent: 10, count: 2, permalink: '' },
  { id: 30, name: 'Lighting', slug: 'lighting', parent: 0, count: 2, permalink: `${SITE}/c/lighting/` },
  { id: 15, name: 'Uncategorized', slug: 'uncategorized', parent: 0, count: 1, permalink: `${SITE}/c/uncategorized/` },
  { id: 22, name: 'Empty', slug: 'empty', parent: 0, count: 0, permalink: `${SITE}/c/empty/` },
];
const cat = (id) => {
  const c = MIRROR_CATEGORIES.find((x) => x.id === id);
  return { id: c.id, name: c.name, slug: c.slug };
};

/** 12 products: 2 pages at pageSize 10. total_sales drives popularity, date the date order. */
export function mirrorCatalog() {
  return [
    product(1, 'Catalogue Only Armchair', 0, { is_purchasable: false, categories: [cat(20)], total_sales: 99, date: '2025-01-01' }),
    product(2, 'Nordic Oak Table', 49900, { categories: [cat(21)], total_sales: 50, date: '2026-03-01' }),
    product(3, 'Grey Sofa', 129900, { categories: [cat(20)], total_sales: 80, date: '2026-02-01' }),
    product(4, 'Kék Bársony Fotel', 89900, {
      slug: 'kek-barsony-fotel',
      on_sale: true,
      prices: { price: '89900', regular_price: '99900', sale_price: '89900', currency_code: 'EUR', currency_minor_unit: 2 },
      categories: [cat(20)],
      total_sales: 10,
      date: '2026-12-01',
    }),
    product(5, 'Hidden Spare Part', 1999, { visibility: 'hidden', categories: [cat(15)], total_sales: 0, date: '2024-01-01' }),
    product(6, 'Velvet Chair', 15900, { is_in_stock: false, categories: [cat(20)], total_sales: 5, date: '2026-04-01' }),
    product(7, 'Search Only Lamp', 4900, { visibility: 'search', categories: [cat(30)], total_sales: 1, date: '2026-05-01' }),
    product(8, 'Catalog Only Lamp', 5900, { visibility: 'catalog', categories: [cat(30)], total_sales: 1, date: '2026-06-01' }),
    product(9, 'Modular Sofa', 99900, { prices: variablePrices, is_in_stock: true, is_on_backorder: true, categories: [cat(20)], total_sales: 30, date: '2026-07-01' }),
    product(10, 'Oak Shelf', 19900, { categories: [cat(21)], total_sales: 2, date: '2026-08-01' }),
    product(11, 'Walnut Shelf', 24900, { categories: [cat(21)], total_sales: 2, date: '2026-09-01' }),
    product(12, 'Pine Stool', 6900, { categories: [cat(20)], total_sales: 0, date: '2026-10-01' }),
  ];
}

const mirrorConfig = (mirror = {}, catalog = {}) => ({
  ...exampleConfig,
  catalog: { ...exampleConfig.catalog, source: 'store-api', orderby: ['popularity', 'date', 'title', 'price'], ...catalog, mirror: { pageSize: 10, ...mirror } },
});

function setup({ mirror, catalog, products = mirrorCatalog(), categories = MIRROR_CATEGORIES, override, env = {} } = {}) {
  const store = mockStore({ products, categories, override });
  const db = createD1();
  const clock = { now: T0 };
  const logs = [];
  const worker = createWorker(mirrorConfig(mirror, catalog), {
    fetch: store.fetch,
    caches: null,
    now: () => clock.now,
    log: (line) => logs.push(JSON.parse(line)),
    sync: { pauseMs: 0 },
  });
  const fullEnv = { CATALOG_DB: db, ...env };
  return {
    store,
    db,
    clock,
    logs,
    worker,
    env: fullEnv,
    sync: () => worker.scheduled({ cron: '*/30 * * * *', scheduledTime: clock.now }, fullEnv, {}),
    call: (name, args, env = fullEnv) => callTool(worker, env, name, args),
  };
}

async function callTool(worker, env, name, args = {}) {
  const res = await worker.fetch(
    new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
    env,
    {},
  );
  const body = await res.json();
  const text = body.result.content[0].text;
  return { isError: body.result.isError, text, data: body.result.isError ? null : JSON.parse(text), structured: body.result.structuredContent };
}

const ids = (r) => r.data.products.map((p) => p.id);

// ---------------------------------------------------------------------------------------------------------
// Before the first sync, missing binding, staleness
// ---------------------------------------------------------------------------------------------------------

test('before the first sync the tools answer "not ready" with a retry hint, and never call the store', async () => {
  const m = setup();
  const r = await m.call('search_products', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /not ready yet/);
  assert.match(r.text, /Please retry in 1800 s/);
  assert.equal(m.store.calls.length, 0);
});

test('a missing D1 binding is a permanent error', async () => {
  const m = setup();
  const r = await m.call('search_products', {}, {});
  assert.equal(r.isError, true);
  assert.match(r.text, /D1 binding "CATALOG_DB" is missing/);
  assert.match(r.text, /Retrying the same request will not help/);
});

test('after a sync the tools read D1 only; an outdated copy is refused instead of served', async () => {
  const m = setup();
  const result = await m.sync();
  assert.equal(result.ok, true, JSON.stringify(result));
  const callsAfterSync = m.store.calls.length;
  const r = await m.call('search_products', {});
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.data_as_of, new Date(T0).toISOString());
  assert.equal(r.structured.data_as_of, r.data.data_as_of);
  assert.equal(m.store.calls.length, callsAfterSync, 'no store request for a tool call');

  m.clock.now = T0 + 179 * MIN;
  assert.equal((await m.call('search_products', {})).isError, false, 'within maxAgeMinutes (180)');
  m.clock.now = T0 + 181 * MIN;
  const stale = await m.call('get_product_details', { id: 2 });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /out of date \(its data is 3 hours old\)/);
  assert.match(stale.text, /Please retry in 1800 s/);
});

test('the usage log marks mirror reads', async () => {
  const m = setup();
  await m.sync();
  await m.call('search_products', { query: 'sofa' });
  const line = m.logs.find((l) => l.event === 'tool_call');
  assert.equal(line.source, 'mirror');
  assert.equal(typeof line.db_ms, 'number');
  const syncLine = m.logs.find((l) => l.event === 'catalog_sync');
  assert.equal(syncLine.ok, true);
  assert.equal(syncLine.products, 12);
});

// ---------------------------------------------------------------------------------------------------------
// search_products
// ---------------------------------------------------------------------------------------------------------

test('default search: popularity order, purchasable and catalog-visible products only', async () => {
  const m = setup();
  await m.sync();
  const r = await m.call('search_products', {});
  // 1 is not purchasable, 5 is hidden, 7 is "search only"; ties (10, 11) by newest id first.
  assert.deepEqual(ids(r), [3, 2, 9, 4, 6, 11, 10, 8, 12]);
  assert.equal(r.data.total_matches, 9);
  assert.equal(r.data.total_pages, 1);
  assert.equal(r.data.excluded_unpurchasable, undefined, 'filtered in SQL: totals are exact');
  const sofa = r.data.products.find((p) => p.id === 3);
  assert.equal(sofa.price, 1299);
  assert.equal(sofa.short_description, 'Short & sweet');
});

test('a query searches name and SKU, every word, case- and accent-insensitive, with search visibility', async () => {
  const m = setup();
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { query: 'kek fotel' })), [4]);
  assert.deepEqual(ids(await m.call('search_products', { query: 'BÁRSONY' })), [4]);
  assert.deepEqual(ids(await m.call('search_products', { query: 'table oak' })), [2], 'word order does not matter');
  assert.deepEqual(ids(await m.call('search_products', { query: 'sku-11' })), [11]);
  assert.deepEqual(ids(await m.call('search_products', { query: 'lamp' })), [7], '"search only" found, "catalog only" not');
  assert.deepEqual(ids(await m.call('search_products', { query: 'spare' })), [], 'hidden products never in lists');
  assert.deepEqual(ids(await m.call('search_products', { query: '100%_' })), [], 'LIKE wildcards are literal');
});

test('category filter includes descendants; slug or id', async () => {
  const m = setup();
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { category: '10' })), [3, 2, 9, 4, 6, 11, 10, 12]);
  assert.deepEqual(ids(await m.call('search_products', { category: 'tables' })), [2, 11, 10]);
  const none = await m.call('search_products', { category: 'no-such-category' });
  assert.equal(none.data.total_matches, 0);
  assert.equal(none.data.note, 'No products match these filters.');
});

test('price filters overlap the price range (variable products), in minor units', async () => {
  const m = setup();
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { min_price: 1500 })), [9], 'range 999–1999 reaches 1500');
  assert.deepEqual(ids(await m.call('search_products', { min_price: 500, max_price: 1000 })), [9, 4]);
  assert.deepEqual(ids(await m.call('search_products', { max_price: 159 })), [6, 8, 12]);
});

test('stock, sale and SKU filters', async () => {
  const m = setup();
  await m.sync();
  const inStock = ids(await m.call('search_products', { in_stock_only: true }));
  assert.ok(!inStock.includes(6) && !inStock.includes(9), 'out of stock and backorder are not "instock"');
  assert.deepEqual(ids(await m.call('search_products', { on_sale: true })), [4]);
  assert.ok(!ids(await m.call('search_products', { on_sale: false })).includes(4));
  assert.deepEqual(ids(await m.call('search_products', { sku: 'SKU-2,SKU-12' })), [2, 12]);
});

test('sorting by title (accent-folded), price and date', async () => {
  const m = setup();
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'title', per_page: 4 })), [8, 3, 4, 9], 'Catalog, Grey, Kék (as "kek"), Modular');
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'price', per_page: 3 })), [8, 12, 6], '59.00, 69.00, 159.00');
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'price', order: 'desc', per_page: 3 })), [9, 3, 4], 'variable product by its highest price');
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'date', per_page: 3 })), [4, 12, 11]);
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'popularity', order: 'asc', per_page: 2 })), [12, 8]);
});

test('pagination: exact totals, and a page past the end still reports them', async () => {
  const m = setup();
  await m.sync();
  const p2 = await m.call('search_products', { per_page: 4, page: 2 });
  assert.deepEqual(ids(p2), [6, 11, 10, 8]);
  assert.equal(p2.data.total_matches, 9);
  assert.equal(p2.data.total_pages, 3);
  const past = await m.call('search_products', { per_page: 4, page: 9 });
  assert.deepEqual(ids(past), []);
  assert.equal(past.data.total_matches, 9);
  assert.equal(past.data.note, 'Page 9 is past the last page (3).');
});

test('hideUnpurchasable: false keeps catalogue-only products', async () => {
  const m = setup({ catalog: { hideUnpurchasable: false } });
  await m.sync();
  const r = await m.call('search_products', {});
  assert.equal(r.data.products[0].id, 1);
  assert.equal(r.data.products[0].purchasable, false);
});

// ---------------------------------------------------------------------------------------------------------
// get_product_details, list_categories
// ---------------------------------------------------------------------------------------------------------

test('product details by id or slug, hidden products included (like their URL)', async () => {
  const m = setup();
  await m.sync();
  const byId = await m.call('get_product_details', { id: 5 });
  assert.equal(byId.isError, false, byId.text);
  assert.equal(byId.data.name, 'Hidden Spare Part');
  assert.equal(byId.data.description, 'Long description');
  assert.deepEqual(byId.data.attributes, [{ name: 'Colour', terms: ['Grey'] }]);
  assert.equal(byId.data.images.length, 2);
  assert.equal(byId.data.data_as_of, new Date(T0).toISOString());
  const bySlug = await m.call('get_product_details', { slug: 'kek-barsony-fotel' });
  assert.equal(bySlug.data.id, 4);
  assert.equal(bySlug.data.regular_price, 999);
  const missing = await m.call('get_product_details', { id: 999 });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'No product found with id 999.');
});

test('categories: counts of browsable products incl. subcategories, excluded ones left out, search at any level', async () => {
  const m = setup();
  await m.sync();
  const top = await m.call('list_categories', {});
  assert.deepEqual(
    top.data.categories.map((c) => [c.slug, c.count]),
    [['furniture', 8], ['lighting', 1]],
    'Furniture counts its subcategories; Lighting only the catalog-visible lamp; 15 is excluded, 22 is empty',
  );
  assert.equal(top.data.data_as_of, new Date(T0).toISOString());
  const children = await m.call('list_categories', { parent: 10 });
  assert.deepEqual(children.data.categories.map((c) => [c.name, c.count]), [['Sofas', 5], ['Tables & Desks', 3]], 'the catalogue-only armchair is not counted');
  assert.equal(children.data.categories[1].url, `${SITE}/product-category/tables/`);
  const found = await m.call('list_categories', { search: 'DESK' });
  assert.deepEqual(found.data.categories.map((c) => c.id), [21]);
  const paged = await m.call('list_categories', { parent: 10, per_page: 1, page: 2 });
  assert.equal(paged.data.total, 2);
  assert.equal(paged.data.total_pages, 2);
  assert.equal(paged.data.categories[0].id, 21);
});

// ---------------------------------------------------------------------------------------------------------
// The sync: requests, writes, safety
// ---------------------------------------------------------------------------------------------------------

test('a sync makes few, strictly sequential requests', async () => {
  const m = setup({ env: { SYNC_KEY: 'k3y' } });
  const result = await m.sync();
  // 2 product pages + hidden + 2 visibility totals + 2 visibility ID lists ("catalog/search only" exist)
  // + newest + categories
  assert.equal(result.requests, 9, JSON.stringify(result));
  assert.equal(m.store.stats.maxInFlight, 1, 'never two requests at the same time');
  const first = m.store.calls[0];
  assert.equal(first.url.searchParams.get('orderby'), 'popularity');
  assert.equal(first.url.searchParams.get('per_page'), '10');
  assert.match(first.url.searchParams.get('_fields'), /description/);
  assert.equal(first.init.headers['X-MCP-Edge-Sync'], 'k3y');
  assert.match(first.init.headers['User-Agent'], /^mcp-edge-woocommerce\//);
});

test('without "catalog only" / "search only" products, visibility costs two one-product requests', async () => {
  const products = mirrorCatalog().filter((p) => p.id !== 7 && p.id !== 8);
  const m = setup({ products });
  const result = await m.sync();
  assert.equal(result.requests, 6, '10 products fit one page');
  const r = await m.call('search_products', { query: 'spare' });
  assert.deepEqual(ids(r), [], 'hidden still excluded');
});

test('restRoute: the sync uses the ?rest_route= form', async () => {
  const m = setup({ catalog: { restRoute: true } });
  assert.equal((await m.sync()).ok, true);
  assert.ok(m.store.calls.every((c) => c.url.pathname === '/' && c.url.searchParams.get('rest_route').startsWith('/wc/store/v1/')));
});

test('only changed rows are written; removed products disappear after a complete crawl', async () => {
  const products = mirrorCatalog();
  const m = setup({ products });
  const first = await m.sync();
  assert.equal(first.changed, 12);

  const writes = () => m.db.log.filter((sql) => sql.startsWith('INSERT INTO stage_')).length;
  const before = writes();
  const again = await m.sync();
  assert.equal(again.changed, 0, 'nothing changed: no product row written');
  assert.equal(writes(), before, 'nothing staged');
  assert.equal(again.categories_changed, false);

  products[2] = { ...products[2], prices: { ...products[2].prices, price: '119900', sale_price: '119900' }, on_sale: true };
  m.clock.now = T0 + 30 * MIN;
  const third = await m.sync();
  assert.equal(third.changed, 1, 'only the repriced product');
  assert.equal(third.price_changes, 1);
  const sofa = await m.call('get_product_details', { id: 3 });
  assert.equal(sofa.data.price, 1199);
  assert.equal(sofa.data.data_as_of, new Date(T0 + 30 * MIN).toISOString());

  products.splice(11, 1); // product 12 deleted in the shop: also shifts the date ranking of newer products
  const fourth = await m.sync();
  assert.equal(fourth.removed, 1);
  assert.equal(fourth.products, 11);
  assert.equal((await m.call('get_product_details', { id: 12 })).isError, true);
  assert.equal(m.db.rows('SELECT COUNT(*) AS n FROM product_details')[0].n, 11);
});

test('a large shrink is applied only when the next sync confirms it', async () => {
  const products = mirrorCatalog();
  const m = setup({ products });
  await m.sync();
  products.splice(3); // 12 → 3 products (75 % fewer)
  const first = await m.sync();
  assert.equal(first.removed, 0);
  assert.match(first.warnings[0], /shrank from 12 to 3 products; removals wait for the next sync/);
  assert.equal((await m.call('get_product_details', { id: 9 })).isError, false, 'still served');
  const second = await m.sync();
  assert.equal(second.removed, 9);
  assert.equal(second.products, 3);
  assert.equal((await m.call('get_product_details', { id: 9 })).isError, true);
});

test('a failing request ends the sync; the copy keeps its content and the error is recorded', async () => {
  let fail = false;
  const m = setup({ override: (url) => (fail && url.searchParams.get('page') === '2' ? new Response('busy', { status: 503 }) : undefined) });
  await m.sync();
  fail = true;
  m.clock.now = T0 + 30 * MIN;
  const result = await m.sync();
  assert.equal(result.ok, false);
  assert.equal(result.error, '/products: the store answered HTTP 503');
  const r = await m.call('search_products', {});
  assert.equal(r.isError, false);
  assert.equal(r.data.data_as_of, new Date(T0).toISOString(), 'the previous copy, with its own time');
  assert.equal(r.data.total_matches, 9);
  const meta = Object.fromEntries(m.db.rows('SELECT key, value FROM sync_meta').map((x) => [x.key, x.value]));
  assert.equal(meta.last_error, '/products: the store answered HTTP 503');
  assert.equal(meta.lease, undefined, 'lease released');
});

test('an incomplete crawl (store total changed) publishes nothing', async () => {
  const products = mirrorCatalog();
  let lie = false;
  const m = setup({
    products,
    override: (url) => {
      if (!lie || !url.pathname.endsWith('/products') || url.searchParams.get('orderby') !== 'popularity' || url.searchParams.get('catalog_visibility')) {
        return undefined;
      }
      const page = Number(url.searchParams.get('page'));
      const list = page === 1 ? products.slice(0, 10) : products.slice(10);
      return new Response(JSON.stringify(list), { headers: { 'X-WP-Total': page === 1 ? '13' : '12', 'X-WP-TotalPages': '2' } });
    },
  });
  await m.sync();
  products.pop();
  products[0] = { ...products[0], prices: { ...products[0].prices, price: '1', sale_price: '1' } };
  lie = true;
  m.clock.now = T0 + 30 * MIN;
  const result = await m.sync();
  assert.equal(result.ok, false);
  assert.match(result.error, /incomplete crawl \(the store counted 13 products, 11 were read\); nothing published/);
  const r = await m.call('search_products', {});
  assert.equal(r.data.data_as_of, new Date(T0).toISOString(), 'data_as_of unchanged');
  assert.equal(m.db.rows('SELECT COUNT(*) AS n FROM products')[0].n, 12, 'nothing removed or rewritten');
});

test('one malformed product keeps its previous version; deletions still apply', async () => {
  const products = mirrorCatalog();
  const m = setup({ products });
  await m.sync();
  products[1] = { ...products[1], name: null };
  products.pop();
  const result = await m.sync();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.removed, 1, 'product 12 was deleted in the shop');
  assert.match(result.warnings[0], /1 malformed product\(s\) skipped \(2\); they keep their previous version/);
  assert.equal((await m.call('get_product_details', { id: 2 })).data.name, 'Nordic Oak Table', 'previous version kept');
  products[2] = { ...products[2], name: null };
  const two = await m.sync();
  assert.equal(two.ok, false, 'two of eleven malformed: more than 1 %');
});

test('a running sync holds a lease; a second one is skipped', async () => {
  const m = setup();
  await m.sync();
  m.db.sqlite.prepare("INSERT INTO sync_meta (key, value) VALUES ('lease', ?)").run(`${T0 + 10 * MIN}|someone-else`);
  const skipped = await m.sync();
  assert.deepEqual(skipped, { ok: false, skipped: true, reason: 'another sync is running' });
  m.clock.now = T0 + 11 * MIN;
  assert.equal((await m.sync()).ok, true, 'an expired lease is taken over');
});

test('a D1 failure during a tool call is a retryable error', async () => {
  const m = setup();
  await m.sync();
  m.db.failOn(/FROM products/);
  const r = await m.call('search_products', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /the catalog database did not answer\. Please retry/);
});

test('the scheduled handler does nothing when the mirror is off', async () => {
  const store = mockStore();
  const worker = createWorker({ ...exampleConfig, catalog: { source: 'live' }, ucp: { enabled: false } }, { fetch: store.fetch, caches: null, log: () => {} });
  assert.equal(await worker.scheduled({}, {}, {}), undefined);
  assert.equal(store.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------
// Texts, config, helpers
// ---------------------------------------------------------------------------------------------------------

test('with the mirror, tool and discovery texts do not claim live data', async () => {
  const m = setup();
  const res = await m.worker.fetch(new Request(`${SITE}/.well-known/mcp.json`), m.env, {});
  const doc = await res.json();
  assert.doesNotMatch(doc.description, /live/);
  assert.match(doc.description, /synchronized with the store every 30 minutes/);
  const search = doc.tools.find((t) => t.name === 'search_products');
  assert.match(search.description, /synchronized with the store every 30 minutes; data_as_of tells when the data was produced/);
  assert.deepEqual(listRoutes(mirrorConfig()), listRoutes(exampleConfig), 'no extra public routes');
});

test('mirror config: defaults, validation and the cron expression', () => {
  const cfg = normalizeConfig(mirrorConfig({ pageSize: undefined }));
  assert.deepEqual({ ...cfg.catalog.mirror }, { enabled: true, binding: 'CATALOG_DB', syncMinutes: 30, maxAgeMinutes: 180, pageSize: 100, maxShrinkPercent: 50 });
  assert.equal(normalizeConfig(exampleConfig).catalog.mirror.maxAgeMinutes, 2160, 'a feed copy may be a day old');
  assert.equal(normalizeConfig({ ...exampleConfig, catalog: { source: 'live' }, ucp: { enabled: false } }).catalog.mirror.enabled, false);
  assert.throws(() => normalizeConfig(mirrorConfig({ enabled: true })), /catalog\.mirror\.enabled was replaced by catalog\.source/);
  assert.throws(() => normalizeConfig({ ...exampleConfig, catalog: { ...exampleConfig.catalog, orderby: ['popularity'] } }), /'popularity' needs sales data/);
  assert.throws(() => normalizeConfig(mirrorConfig({ syncMinutes: 7 })), /syncMinutes must be one of/);
  assert.throws(() => normalizeConfig(mirrorConfig({ maxAgeMinutes: 40 })), /maxAgeMinutes must be an integer between 2 × syncMinutes/);
  assert.throws(() => normalizeConfig(mirrorConfig({ pageSize: 500 })), /pageSize must be an integer between 10 and 100/);
  assert.throws(() => normalizeConfig(mirrorConfig({ binding: 'bad name' })), /binding must be/);
  assert.equal(normalizeConfig(mirrorConfig({ syncMinutes: 120 })).catalog.mirror.maxAgeMinutes, 360);
  assert.equal(syncCron(30), '*/30 * * * *');
  assert.equal(syncCron(120), '0 */2 * * *');
  assert.equal(syncCron(1440), '0 3 * * *');
});

test('fold and searchTerms', () => {
  assert.equal(fold('  Kék   BÁRSONY Fotel – Ő Ű '), 'kek barsony fotel - o u', 'dashes compare equal');
  assert.deepEqual(searchTerms('Oak oak  TABLE'), ['oak', 'table']);
  assert.equal(searchTerms('a b c d e f g h i j').length, 8);
});

test('the categories fixture of the live-mode tests is untouched', () => {
  assert.equal(CATEGORIES.length, 4);
  assert.ok(STORE.endsWith('/wp-json/wc/store/v1'));
});
