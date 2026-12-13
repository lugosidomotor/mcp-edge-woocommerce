/**
 * Capabilities of the catalog copy beyond search: variant-level matching, batch lookup, similar products,
 * facets, price history, atomic publishing, operator endpoints, UCP catalog, and search by meaning.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpHandler } from '../src/mcp.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { isoDigits } from '../src/ucp.mjs';
import { BUILD, feedConfig, feedItems, feedXml, ids, item, MIN, setup, sofaItems, T0 } from './feed-fixtures.mjs';
import { SITE } from './helpers.mjs';

const withSofas = () => feedXml({ items: [...feedItems(), ...sofaItems()] });

// ---------------------------------------------------------------------------------------------------------
// Variant-level matching (review P2: filters must hold on ONE variant)
// ---------------------------------------------------------------------------------------------------------

test('filters are checked on one and the same variant', async () => {
  const m = setup({ xml: withSofas() });
  await m.sync();
  const none = await m.call('search_products', { query: 'kék kanapé', max_price: 160000, in_stock_only: true });
  assert.deepEqual(ids(none), [], 'blue is 250 000, the 100 000 one is green and out of stock, the 150 000 one is red');
  const blue = await m.call('search_products', { query: 'kék kanapé' });
  assert.deepEqual(ids(blue), [700]);
  assert.deepEqual(blue.data.products[0].matching_variant_ids, [702]);
  assert.deepEqual(ids(await m.call('search_products', { color: 'kek', max_price: 260000, in_stock_only: true })), [700], 'accent-insensitive colour');
  assert.deepEqual(ids(await m.call('search_products', { color: 'zöld', in_stock_only: true })), [], 'the green one is out of stock');
  const cheapRed = await m.call('search_products', { query: 'kanapé', max_price: 160000, in_stock_only: true });
  assert.deepEqual(cheapRed.data.products[0].matching_variant_ids, [701]);
});

// ---------------------------------------------------------------------------------------------------------
// New tools
// ---------------------------------------------------------------------------------------------------------

test('get_products: several at once by product ID, variant ID or slug; unknown ones listed', async () => {
  const m = setup();
  await m.sync();
  const r = await m.call('get_products', { ids: [101, 502, 999], slugs: ['nova-hr-matrac'] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.data.products.map((p) => p.id), [101, 500], 'the variant and the slug both resolve to 500, listed once');
  assert.deepEqual(r.data.not_found, [999]);
  const mattress = r.data.products[1];
  assert.equal(mattress.variants_total, 3);
  assert.ok(mattress.description.length <= 600);
  assert.equal((await m.call('get_products', {})).isError, true);
  assert.match((await m.call('get_products', { ids: Array.from({ length: 21 }, (_, i) => i + 1) })).text, /ids must have at most 20 items/);
});

test('find_similar_products: same category first, then the parent, close in price, in stock by default', async () => {
  const m = setup({ xml: withSofas() });
  await m.sync();
  const r = await m.call('find_similar_products', { id: 701, per_page: 3 });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.base.id, 700, 'a variant ID finds its product');
  assert.equal(r.data.method, 'category_price');
  assert.ok(!ids(r).includes(700));
  assert.ok(r.data.products.every((p) => p.stock_status === 'instock'));
  assert.equal((await m.call('find_similar_products', { id: 424242 })).text, 'No product found with id 424242.');
});

test('get_catalog_facets: count, price range, stock, categories and the variants’ sizes / colours', async () => {
  const m = setup({ xml: withSofas() });
  await m.sync();
  const all = await m.call('get_catalog_facets', {});
  assert.equal(all.isError, false, all.text);
  assert.equal(all.data.total_products, 5);
  assert.deepEqual(all.data.price, { min: 12900, max: 250000, currency: 'HUF' });
  assert.deepEqual(all.data.stock, { instock: 4, onbackorder: 1 });
  assert.deepEqual(all.data.sizes.map((s) => s.value), ['160x200 cm', '80x200 cm', '90x200 cm']);
  assert.deepEqual(
    all.data.colors.map((c) => [c.value, c.count]),
    [
      ['Kék', 1],
      ['Piros', 1],
      ['terrakotta', 1],
      ['Zöld', 1],
    ],
  );
  const sofas = await m.call('get_catalog_facets', { query: 'kanapé', in_stock_only: true });
  assert.deepEqual(sofas.data.colors.map((c) => c.value), ['Kék', 'Piros'], 'only colours of in-stock variants');
  assert.deepEqual(sofas.data.price, { min: 100000, max: 250000, currency: 'HUF' }, 'the product range');
});

test('get_catalog_changes: price drops and new products since the first snapshot', async () => {
  const m = setup();
  await m.sync();
  const baseline = await m.call('get_catalog_changes', {});
  assert.deepEqual([baseline.data.price_drops, baseline.data.new_products], [[], []], 'the first snapshot is the baseline');
  m.clock.now = T0 + 3 * 60 * MIN;
  const newItem = item({ id: 801, title: 'Új pouf', description: 'x', link: `${SITE}/shop/pouf/`, image_link: `${SITE}/p.jpg`, availability: 'in stock', price: '19900 HUF', product_type: 'Bútorok' });
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 14:00:00 +0000', items: [...feedItems().map((x) => x.replace('44900 HUF', '39900 HUF').replace('<g:price>12900 HUF', '<g:price>13900 HUF')), newItem] });
  const r = await m.sync();
  assert.equal(r.price_changes, 2);
  const changes = await m.call('get_catalog_changes', { days: 1 });
  assert.deepEqual(changes.data.price_drops.map((p) => [p.id, p.old_price, p.new_price, p.change_percent]), [[101, 44900, 39900, -11.1]]);
  assert.deepEqual(changes.data.price_increases.map((p) => [p.id, p.old_price, p.new_price]), [[301, 12900, 13900]]);
  assert.deepEqual(changes.data.new_products.map((p) => p.id), [801]);
});

// ---------------------------------------------------------------------------------------------------------
// Atomic publishing, fencing, schema versions (review P1)
// ---------------------------------------------------------------------------------------------------------

test('a failure while publishing leaves the published copy exactly as it was', async () => {
  const m = setup();
  await m.sync();
  const snapshot = () => JSON.stringify(m.db.rows('SELECT id, hash FROM products ORDER BY id')) + JSON.stringify(m.db.rows("SELECT key, value FROM sync_meta WHERE key IN ('data_as_of', 'feed_build') ORDER BY key"));
  const before = snapshot();
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: feedItems().map((x) => x.replace('12900 HUF', '11900 HUF')).filter((x) => !x.includes('<g:id>101<')) });
  m.db.failOn(/^DELETE FROM product_variants WHERE product_id NOT IN/); // in the middle of the publishing transaction
  const failed = await m.sync();
  assert.equal(failed.ok, false);
  assert.equal(snapshot(), before, 'nothing of the new snapshot is visible');
  assert.equal((await m.call('get_product_details', { id: 301 })).data.price, 12900);
  const retry = await m.sync();
  assert.equal(retry.ok, true, 'the next run publishes it');
  assert.equal((await m.call('get_product_details', { id: 301 })).data.price, 11900);
  assert.equal((await m.call('get_product_details', { id: 101 })).isError, true);
});

test('a run that lost its lease publishes nothing', async () => {
  const m = setup();
  const batch = m.db.batch.bind(m.db);
  m.db.batch = async (statements) => {
    const result = await batch(statements);
    if (statements.some((s) => s.sql.startsWith('INSERT INTO stage_products'))) {
      m.db.sqlite.prepare("UPDATE sync_meta SET value = '9999999999999|someone-else' WHERE key = 'lease'").run();
    }
    return result;
  };
  const r = await m.sync();
  assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: 'the lease was lost before publishing; nothing published' });
  assert.equal(m.db.rows('SELECT COUNT(*) AS n FROM products')[0].n, 0);
  assert.equal(m.db.rows("SELECT value FROM sync_meta WHERE key = 'data_as_of'").length, 0);
});

test('schema 1 (4.0.0): derived tables rebuilt, old bookkeeping dropped', async () => {
  const m = setup();
  m.db.sqlite.exec("CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO sync_meta VALUES ('schema_version', '1'), ('synced_at', '1'); CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT, search_text TEXT)");
  const r = await m.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(m.db.rows("SELECT value FROM sync_meta WHERE key = 'schema_version'")[0].value, '3');
  assert.equal(m.db.rows("SELECT COUNT(*) AS n FROM sync_meta WHERE key = 'synced_at'")[0].n, 0);
  assert.equal((await m.call('get_product_details', { id: 500 })).data.id, 500);
});

test('schema 2 (4.1.0) → 3 keeps price history and first appearances', async () => {
  const m = setup();
  m.db.sqlite.exec(`CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO sync_meta VALUES ('schema_version', '2'), ('data_as_of', '1'), ('feed_build', 'old');
    CREATE TABLE products (id INTEGER PRIMARY KEY, summary TEXT, first_seen_at INTEGER);
    INSERT INTO products VALUES (101, '{}', ${T0 - 86400e3}), (500, '{}', NULL);
    CREATE TABLE price_history (product_id INTEGER NOT NULL, variant_id INTEGER NOT NULL, old_price INTEGER NOT NULL, new_price INTEGER NOT NULL, changed_at INTEGER NOT NULL);
    INSERT INTO price_history VALUES (101, 101, 52900, 49900, ${T0 - 3600e3});`);
  const r = await m.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(m.db.rows('SELECT product_id, old_price, new_price FROM price_history').map((x) => ({ ...x })), [{ product_id: 101, old_price: 52900, new_price: 49900 }], 'history kept');
  const firstSeen = Object.fromEntries(m.db.rows('SELECT product_id, first_seen_at FROM product_history').map((x) => [x.product_id, x.first_seen_at]));
  assert.equal(firstSeen[101], T0 - 86400e3, 'first appearance kept');
  assert.equal(firstSeen[500], null, 'still part of the baseline');
  assert.equal(firstSeen[201], Date.parse(BUILD), 'not in the 4.1.0 copy: new now');
  assert.equal(r.requests, 2, 'the feed build was reset, so the whole feed is read');
  const changes = await m.call('get_catalog_changes', { days: 2 });
  assert.deepEqual(changes.data.price_drops.map((x) => x.id), [101]);
});

// ---------------------------------------------------------------------------------------------------------
// Operator endpoints
// ---------------------------------------------------------------------------------------------------------

test('POST /mcp/sync and GET /mcp/status need ADMIN_KEY; status reports freshness and failures', async () => {
  const noKey = setup();
  assert.equal((await noKey.http('/mcp/status')).status, 404);
  const m = setup({ env: { ADMIN_KEY: 'admin-secret' } });
  const auth = { Authorization: 'Bearer admin-secret' };
  assert.equal((await m.http('/mcp/status', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await m.http('/mcp/sync', { headers: auth })).status, 405, 'sync is POST');
  const empty = await (await m.http('/mcp/status', { headers: auth })).json();
  assert.deepEqual([empty.healthy, empty.data_as_of, empty.products], [false, null, 0]);
  const run = await m.http('/mcp/sync', { method: 'POST', headers: auth });
  assert.equal(run.status, 200);
  assert.equal((await run.json()).products, 5);
  const status = await (await m.http('/mcp/status', { headers: auth })).json();
  assert.equal(status.healthy, true);
  assert.equal(status.products, 5);
  assert.equal(status.data_as_of, new Date(Date.parse(BUILD)).toISOString());
  assert.equal(status.consecutive_failures, 0);
  m.server.state.status = 503;
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000' });
  await m.sync();
  await m.sync();
  const failing = await (await m.http('/mcp/status', { headers: auth })).json();
  assert.deepEqual([failing.healthy, failing.consecutive_failures, failing.last_error], [false, 2, 'feed: the store answered HTTP 503']);
});

test('a tool result above 512 KB is refused, not truncated', async () => {
  const cfg = normalizeConfig(feedConfig());
  const big = { name: 'big', title: 'Big', description: 'x', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: {}, run: async () => ({ blob: 'x'.repeat(600 * 1024) }) };
  const handler = createMcpHandler(cfg, [big], () => {});
  const res = await handler(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'big' } }) }), {});
  const body = await res.json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /too large \(600 KB\)/);
});

// ---------------------------------------------------------------------------------------------------------
// UCP catalog (2026-08-25)
// ---------------------------------------------------------------------------------------------------------

test('UCP profile: catalog search + lookup over MCP, no payment handlers', async () => {
  const m = setup();
  const profile = await (await m.http('/.well-known/ucp')).json();
  assert.equal(profile.ucp.version, '2026-08-25');
  assert.deepEqual(profile.ucp.services['dev.ucp.shopping'][0], {
    version: '2026-08-25',
    spec: 'https://ucp.dev/2026-08-25/specification/overview',
    transport: 'mcp',
    schema: 'https://ucp.dev/2026-08-25/services/shopping/mcp.openrpc.json',
    endpoint: `${SITE}/ucp/mcp`,
  });
  assert.deepEqual(Object.keys(profile.ucp.capabilities), ['dev.ucp.shopping.catalog.search', 'dev.ucp.shopping.catalog.lookup']);
  assert.deepEqual(profile.ucp.payment_handlers, {});
  const mcpDoc = await (await m.http('/.well-known/mcp.json')).json();
  assert.equal(mcpDoc.ucp.endpoint, `${SITE}/ucp/mcp`);
  assert.equal(isoDigits('HUF'), 2, 'ISO 4217: HUF has two decimals, whatever the shop uses');
  assert.equal(isoDigits('JPY'), 0);
});

test('UCP search_catalog: ISO minor units, featured variant first, cursor pagination, filters', async () => {
  const m = setup();
  await m.sync();
  const missing = await m.ucp('search_catalog', { query: 'matrac' }, {});
  assert.deepEqual([missing.data.ucp.status, missing.data.messages[0].code], ['error', 'invalid_request']);
  const r = await m.ucp('search_catalog', { query: 'matrac' });
  assert.equal(r.isError, false, r.text);
  const p = r.data.products[0];
  assert.deepEqual([p.id, p.handle, p.title], ['500', 'nova-hr-matrac', 'Nova HR matrac, H3']);
  assert.deepEqual(p.price_range, { min: { amount: 5380000, currency: 'HUF' }, max: { amount: 8980000, currency: 'HUF' } });
  assert.deepEqual(p.categories, [
    { value: 'Matracok', taxonomy: 'merchant' },
    { value: '2696', taxonomy: 'google_product_category' },
  ]);
  assert.deepEqual(p.options, [{ name: 'Size', values: [{ label: '80x200 cm' }, { label: '90x200 cm' }, { label: '160x200 cm' }] }]);
  assert.equal(p.variants[0].id, '501');
  assert.deepEqual(p.variants[0].availability, { available: true });
  assert.deepEqual(p.variants[0].options, [{ name: 'Size', label: '80x200 cm' }]);
  assert.equal(p.variants[0].description.plain.length > 0, true, 'variants carry a description');
  assert.deepEqual(r.data.pagination, { has_next_page: false, total_count: 1 });

  const page1 = await m.ucp('search_catalog', { filters: { categories: ['Bútorok'] }, pagination: { limit: 2 } });
  assert.deepEqual(page1.data.products.map((x) => x.id), ['500', '301']);
  assert.deepEqual(page1.data.pagination, { has_next_page: true, cursor: 'o2', total_count: 3 });
  const page2 = await m.ucp('search_catalog', { filters: { categories: ['Bútorok'] }, pagination: { limit: 2, cursor: 'o2' } });
  assert.deepEqual(page2.data.products.map((x) => x.id), ['201']);
  assert.deepEqual((await m.ucp('search_catalog', { filters: { categories: ['2696'] } })).data.products.map((x) => x.id), ['500'], 'Google category ID');
  const cheap = await m.ucp('search_catalog', { filters: { price: { max: 4500000 } } });
  assert.deepEqual(cheap.data.products.map((x) => x.id), ['301', '201', '101'], '45 000 Ft in ISO minor units');
  const sale = cheap.data.products.find((x) => x.id === '101');
  assert.deepEqual(sale.variants[0].list_price, { amount: 4990000, currency: 'HUF' });
  assert.equal((await m.ucp('search_catalog', { query: 'x', pagination: { cursor: 'bogus' } })).data.messages[0].code, 'invalid_request');
});

test('UCP lookup_catalog: product, variant and handle inputs, exact / featured, not found as info', async () => {
  const m = setup();
  await m.sync();
  const r = await m.ucp('lookup_catalog', { ids: ['502', 'nova-hr-matrac', '101', '999'] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.data.products.map((p) => p.id), ['500', '101']);
  assert.deepEqual(
    r.data.products[0].variants.map((v) => [v.id, v.inputs]),
    [
      ['502', [{ id: '502', match: 'exact' }]],
      ['501', [{ id: 'nova-hr-matrac', match: 'featured' }]],
    ],
  );
  assert.deepEqual(r.data.messages, [{ type: 'info', code: 'not_found', content: '999' }]);
  assert.equal((await m.ucp('lookup_catalog', { ids: [] })).data.ucp.status, 'error');
});

test('UCP get_product: selection, relaxation, availability per option value, variant IDs, errors', async () => {
  const m = setup();
  await m.sync();
  const big = await m.ucp('get_product', { id: '500', selected: [{ name: 'size', label: '160x200 cm' }] });
  const p = big.data.product;
  assert.deepEqual(p.selected, [{ name: 'Size', label: '160x200 cm' }]);
  assert.equal(p.variants[0].id, '503');
  assert.deepEqual(p.variants[0].availability, { available: false });
  assert.deepEqual(p.options[0].values.find((v) => v.label === '160x200 cm'), { label: '160x200 cm', exists: true, available: false });
  assert.deepEqual(p.options[0].values.find((v) => v.label === '80x200 cm'), { label: '80x200 cm', exists: true, available: true });
  const relaxed = await m.ucp('get_product', { id: '500', selected: [{ name: 'Size', label: '200x200 cm' }] });
  assert.deepEqual(relaxed.data.product.selected, [], 'no such size: the selection is relaxed');
  assert.equal(relaxed.data.product.variants[0].id, '501', 'the featured variant');
  const byVariant = await m.ucp('get_product', { id: '502', selected: [{ name: 'Size', label: '80x200 cm' }] });
  assert.equal(byVariant.data.product.variants[0].id, '502', 'a variant ID wins over selected');
  assert.deepEqual(byVariant.data.product.selected, [{ name: 'Size', label: '90x200 cm' }]);
  const missing = await m.ucp('get_product', { id: '424242' });
  assert.deepEqual(missing.data, { ucp: { version: '2026-08-25', status: 'error', capabilities: missing.data.ucp.capabilities }, messages: [{ type: 'error', code: 'not_found', content: 'Product not found: 424242', severity: 'unrecoverable' }] });
  m.clock.now = Date.parse(BUILD) + 3000 * MIN;
  const stale = await m.ucp('get_product', { id: '500' });
  assert.deepEqual([stale.data.messages[0].code, stale.data.messages[0].severity], ['temporarily_unavailable', 'recoverable']);
});

// ---------------------------------------------------------------------------------------------------------
// Search by meaning (Workers AI + Vectorize doubles)
// ---------------------------------------------------------------------------------------------------------

/** Bag-of-words embeddings and an in-memory cosine index: enough to test the plumbing deterministically. */
function semanticDoubles() {
  const DIM = 64;
  const vec = (text) => {
    const v = new Array(DIM).fill(0);
    for (const word of String(text).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2)) {
      let h = 0;
      for (const ch of word) {
        h = (h * 31 + ch.charCodeAt(0)) % DIM;
      }
      v[h] += 1;
    }
    return v;
  };
  const cos = (a, b) => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
  };
  const store = new Map();
  const calls = { embedded: 0 };
  const query = (values, { topK }) => ({ matches: [...store].map(([id, v]) => ({ id, score: cos(values, v) })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, topK) });
  return {
    store,
    calls,
    AI: {
      async run(model, { text }) {
        calls.embedded += text.length;
        return { shape: [text.length, DIM], data: text.map(vec) };
      },
    },
    CATALOG_VECTORS: {
      async upsert(vectors) {
        for (const v of vectors) {
          store.set(v.id, v.values);
        }
      },
      async deleteByIds(list) {
        for (const id of list) {
          store.delete(id);
        }
      },
      query,
      async queryById(id, options) {
        return store.has(id) ? query(store.get(id), options) : { matches: [] };
      },
    },
  };
}

test('search by meaning: embeddings follow the copy, queries rank by similarity, filters still apply', async () => {
  const doubles = semanticDoubles();
  const m = setup({ xml: withSofas(), catalog: { semantic: { enabled: true, perSync: 10 } }, env: { AI: doubles.AI, CATALOG_VECTORS: doubles.CATALOG_VECTORS } });
  const r = await m.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.embeddings, { embedded: 6, removed: 0, pending: 0 });
  const list = await (await m.http('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  assert.deepEqual(list.result.tools.find((t) => t.name === 'search_products').inputSchema.properties.match.enum, ['keyword', 'meaning']);

  const meaning = await m.call('search_products', { query: 'háromszemélyes kanapé', match: 'meaning' });
  assert.equal(meaning.isError, false, meaning.text);
  assert.equal(meaning.data.match, 'meaning');
  assert.equal(meaning.data.products[0].id, 700, 'the sofa is the closest');
  const filtered = await m.call('search_products', { query: 'háromszemélyes kanapé', match: 'meaning', max_price: 50000 });
  assert.ok(!ids(filtered).includes(700), 'price filter still applies');
  assert.equal((await m.call('search_products', { match: 'meaning' })).text, "match 'meaning' needs a query.");

  const similar = await m.call('find_similar_products', { id: 500, in_stock_only: false });
  assert.equal(similar.data.method, 'meaning');

  const before = doubles.calls.embedded;
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: [...feedItems().filter((x) => !x.includes('<g:id>301<')), ...sofaItems()] });
  const next = await m.sync();
  assert.deepEqual(next.embeddings, { embedded: 0, removed: 1, pending: 0 }, 'only the removed product changes the index');
  assert.equal(doubles.calls.embedded, before);
  assert.ok(!doubles.store.has('301'));
});

test('embedding backlog drains over several runs (perSync)', async () => {
  const doubles = semanticDoubles();
  const m = setup({ catalog: { semantic: { enabled: true, perSync: 10 } }, env: { AI: doubles.AI, CATALOG_VECTORS: doubles.CATALOG_VECTORS } });
  const many = Array.from({ length: 23 }, (_, i) => item({ id: 1000 + i, title: `Termék ${i}`, description: 'x', link: `${SITE}/t${i}/`, image_link: `${SITE}/i.jpg`, availability: 'in stock', price: '1000 HUF', product_type: 'Bútorok' }));
  m.server.state.xml = feedXml({ items: many });
  assert.deepEqual((await m.sync()).embeddings, { embedded: 10, removed: 0, pending: 13 });
  assert.deepEqual((await m.sync()).embeddings, { embedded: 10, removed: 0, pending: 3 }, 'an unchanged feed run keeps embedding');
  assert.deepEqual((await m.sync()).embeddings, { embedded: 3, removed: 0, pending: 0 });
});

test('a feed delivered in one chunk is read like a streamed one (linear reader)', async () => {
  const { readFeed, parseItem } = await import('../src/feed.mjs');
  const xml = feedXml({ items: Array.from({ length: 400 }, (_, i) => item({ id: 5000 + i, title: `T${i}`, price: '1 HUF', description: 'x'.repeat(2000) })) });
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(xml));
      controller.close();
    },
  });
  const seen = [];
  const started = process.cpuUsage();
  const r = await readFeed(stream, (x) => seen.push(parseItem(x).id[0]));
  const cpu = process.cpuUsage(started);
  assert.equal(seen.length, 400);
  assert.equal(r.complete, true);
  assert.ok((cpu.user + cpu.system) / 1000 < 2000, 'no quadratic rescans of the buffer');
});

test('UCP needs a catalog copy', () => {
  assert.throws(() => normalizeConfig({ ...feedConfig(), catalog: { source: 'live' }, ucp: { enabled: true } }), /ucp needs a catalog copy/);
  assert.equal(normalizeConfig({ ...feedConfig(), catalog: { source: 'live' }, ucp: { enabled: false } }).ucp.enabled, false);
});

test('a new embedding model re-embeds everything; a persistent index gap is reconciled', async () => {
  const doubles = semanticDoubles();
  const env = { AI: doubles.AI, CATALOG_VECTORS: doubles.CATALOG_VECTORS };
  const m = setup({ catalog: { semantic: { enabled: true, perSync: 50 } }, env });
  assert.equal((await m.sync()).embeddings.embedded, 5);
  const { createWorker } = await import('../src/worker.mjs');
  const other = createWorker(feedConfig({ semantic: { enabled: true, perSync: 50, model: '@cf/other/model' } }), { fetch: m.server.fetch, caches: null, now: () => m.clock.now, log: () => {}, sync: { pauseMs: 0 } });
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000' }); // same products, new build
  const next = await other.scheduled({}, m.env, {});
  assert.equal(next.changed, 5, 'the embedding hash includes the model');
  assert.equal(next.embeddings.embedded, 5);

  let reported = 5;
  doubles.CATALOG_VECTORS.describe = async () => ({ dimensions: 64, vectorCount: reported });
  reported = 2; // the index lost vectors
  assert.equal((await other.scheduled({}, m.env, {})).embeddings.reconciled, undefined, 'one run with a gap may just be indexing lag');
  const fixed = await other.scheduled({}, m.env, {});
  assert.deepEqual([fixed.embeddings.reconciled, fixed.embeddings.embedded], [true, 5], 'second run with the gap: everything re-embedded');
  doubles.CATALOG_VECTORS.describe = async () => ({ dimensions: 1024, vectorCount: 5 });
  m.db.sqlite.exec('DELETE FROM embeddings');
  assert.match((await other.scheduled({}, m.env, {})).embeddings.error, /index has 1024 dimensions, the model returns 64/);
});

// ---------------------------------------------------------------------------------------------------------
// 4.1.1 review fixes
// ---------------------------------------------------------------------------------------------------------

test('one invalid variant keeps the whole product at its previous version', async () => {
  const m = setup();
  await m.sync();
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: feedItems().map((x) => (x.includes('<g:id>503<') ? x.replace('89800 HUF', 'n/a') : x.replace('53800 HUF', '51800 HUF'))) });
  const r = await m.sync();
  assert.equal(r.ok, true, JSON.stringify(r));
  const d = (await m.call('get_product_details', { id: 500 })).data;
  assert.deepEqual(d.variants.map((v) => [v.id, v.price]), [[501, 53800], [502, 54800], [503, 89800]], 'not rebuilt from the two valid variants');
});

test('sale and SKU filters hold on the same variant as the others', async () => {
  const items = [...feedItems(), ...sofaItems().map((x) => (x.includes('<g:id>702<') ? x.replace('<g:price>250000 HUF</g:price>', '<g:price>250000 HUF</g:price>\n      <g:sale_price>240000 HUF</g:sale_price>\n      <g:mpn>LOUNGE-BLUE</g:mpn>') : x))];
  const m = setup({ xml: feedXml({ items }) });
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { query: 'piros kanapé', on_sale: true })), [], 'the red one is not on sale; the blue one is');
  assert.deepEqual(ids(await m.call('search_products', { query: 'kék kanapé', on_sale: true })), [700]);
  assert.deepEqual(ids(await m.call('search_products', { sku: 'LOUNGE-BLUE', color: 'piros' })), [], 'the SKU belongs to the blue variant');
  assert.deepEqual((await m.call('search_products', { sku: 'LOUNGE-BLUE' })).data.products[0].matching_variant_ids, [702]);
});

test('UCP search: the featured variant matches the search; a snapshot change in between is survived', async () => {
  const m = setup();
  await m.sync();
  const big = await m.ucp('search_catalog', { filters: { price: { min: 6000000 } } });
  assert.equal(big.data.products[0].variants[0].id, '503', 'the only variant at 60 000 Ft or more comes first');
  assert.equal(big.data.products[0].variants.length, 1);

  const batch = m.db.batch.bind(m.db);
  let removedOnce = false;
  m.db.batch = async (statements) => {
    const result = await batch(statements);
    if (!removedOnce && statements.some((s) => s.sql.includes('COUNT(*) OVER'))) {
      removedOnce = true; // a new snapshot without product 101 is published right after the search read
      m.db.sqlite.exec('DELETE FROM products WHERE id = 101; DELETE FROM product_details WHERE id = 101; DELETE FROM product_variants WHERE product_id = 101');
    }
    return result;
  };
  const r = await m.ucp('search_catalog', { filters: { categories: ['Kaspók', 'Bútorok'] } });
  assert.equal(r.isError, false, r.text);
  assert.ok(!r.data.products.some((p) => p.id === '101'));
  assert.ok(r.data.products.length > 0);
});

test('staging writes are fenced: a run that lost its lease stages nothing', async () => {
  const m = setup();
  const batch = m.db.batch.bind(m.db);
  m.db.batch = async (statements) => {
    const result = await batch(statements);
    if (statements.some((s) => s.sql.startsWith('DELETE FROM stage_products'))) {
      m.db.sqlite.prepare("UPDATE sync_meta SET value = '9999999999999|someone-else' WHERE key = 'lease'").run();
    }
    return result;
  };
  const r = await m.sync();
  assert.equal(r.error, 'the lease was lost before publishing; nothing published');
  for (const t of ['stage_products', 'stage_details', 'stage_variants', 'stage_categories']) {
    assert.equal(m.db.rows(`SELECT COUNT(*) AS n FROM ${t}`)[0].n, 0, `${t} untouched`);
  }
  assert.equal(m.db.rows("SELECT COUNT(*) AS n FROM sync_meta WHERE key = 'last_error'")[0].n, 0, 'its failure is not recorded over the new owner');
});

test('an unclosed item rejects the feed instead of merging two products', async () => {
  const items = feedItems();
  items[1] = items[1].replace('</item>', '');
  const m = setup({ xml: feedXml({ items }) });
  const r = await m.sync();
  assert.equal(r.ok, false);
  assert.match(r.error, /item 2 is not closed before the next one starts; nothing published/);
});
