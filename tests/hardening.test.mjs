/**
 * v3.1 hardening: catalog visibility, configurable sorting, upstream validation, unified timeouts, numeric
 * limits, cache policy and rest_route mode.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { createStoreApi, cacheTtl, CACHE_NAMESPACE } from '../src/store-api.mjs';
import { createWorker } from '../src/worker.mjs';
import { callTool, makeWorker, mockCaches, mockStore, STORE, SITE } from './helpers.mjs';

test('searches use "search" visibility, browsing uses "catalog" – hidden products never come back', async () => {
  const { worker, store } = makeWorker();
  await callTool(worker, 'search_products', { query: 'sofa' });
  await callTool(worker, 'search_products', { category: 'sofas' });
  const [search, browse] = store.storeCalls().map((c) => c.url.searchParams.get('catalog_visibility'));
  assert.equal(search, 'search');
  assert.equal(browse, 'catalog');
});

test('sort fields come from the config; price sorting can be switched off', async () => {
  const { worker, store } = makeWorker({ catalog: { orderby: ['popularity', 'date', 'title'] } });
  const list = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), {}, {});
  const schema = (await list.json()).result.tools[0].inputSchema.properties.orderby;
  assert.deepEqual(schema.enum, ['popularity', 'date', 'title']);
  const r = await callTool(worker, 'search_products', { orderby: 'price' });
  assert.equal(r.isError, true);
  assert.match(r.text, /orderby must be one of: popularity, date, title/);
  assert.equal(store.storeCalls().length, 0);
  assert.throws(() => makeWorker({ catalog: { orderby: ['random'] } }), /catalog\.orderby must be a non-empty subset/);
});

test('on_sale and sku are passed to the Store API', async () => {
  const { worker, store } = makeWorker();
  await callTool(worker, 'search_products', { on_sale: true, sku: 'SKU-2,SKU-3' });
  await callTool(worker, 'search_products', { on_sale: false });
  const [a, b] = store.storeCalls().map((c) => c.url.searchParams);
  assert.equal(a.get('on_sale'), 'true');
  assert.equal(a.get('sku'), 'SKU-2,SKU-3');
  assert.equal(b.get('on_sale'), 'false');
});

test('a malformed upstream answer is an error, not "no products"', async () => {
  for (const [tool, args, body] of [
    ['search_products', { query: 'x' }, { unexpected: 'object' }],
    ['search_products', { query: 'x' }, [{ name: 'no id' }]],
    ['get_product_details', { id: 2 }, ['not', 'an', 'object']],
    ['list_categories', {}, { categories: [] }],
  ]) {
    const { worker } = makeWorker({}, { override: () => new Response(JSON.stringify(body), { status: 200 }) });
    const r = await callTool(worker, tool, args);
    assert.equal(r.isError, true, `${tool} ${JSON.stringify(body)}`);
    assert.match(r.text, /unexpected response/);
    assert.match(r.text, /Retrying the same request will not help/);
  }
});

test('a timeout or broken connection while the body streams is reported as temporary', async () => {
  const brokenBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('[{"id":1,'));
          controller.error(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
        },
      }),
      { status: 200 },
    );
  const { worker } = makeWorker({}, { override: brokenBody }, { timeoutMs: 2000 });
  const r = await callTool(worker, 'search_products', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /did not answer within 2 s\. Please retry\./);
});

test('Retry-After from the store is passed on', async () => {
  const { worker } = makeWorker({}, { override: () => new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }) });
  const r = await callTool(worker, 'search_products', {});
  assert.match(r.text, /HTTP 429.*Please retry in 30 s\./);
});

test('every successful result matches its declared output schema (required keys and types)', async () => {
  const { worker } = makeWorker();
  const listRes = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), {}, {});
  const schemas = Object.fromEntries((await listRes.json()).result.tools.map((t) => [t.name, t.outputSchema]));
  const typeOk = (value, type) => [].concat(type).some((t) => (t === 'null' ? value === null : t === 'integer' ? Number.isInteger(value) : t === 'array' ? Array.isArray(value) : t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) : typeof value === t));
  const check = (value, schema, path) => {
    assert.ok(typeOk(value, schema.type ?? 'object'), `${path}: ${JSON.stringify(value)} is not ${schema.type}`);
    for (const key of schema.required ?? []) {
      assert.ok(Object.hasOwn(value, key), `${path}.${key} is required`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (value && Object.hasOwn(value, key)) {
        check(value[key], sub, `${path}.${key}`);
      }
    }
    if (schema.items && Array.isArray(value)) {
      value.forEach((item, i) => check(item, schema.items, `${path}[${i}]`));
    }
  };
  for (const [tool, args] of [['search_products', { query: 'o' }], ['get_product_details', { id: 3 }], ['list_categories', {}], ['get_store_info', { topic: 'shipping' }]]) {
    const r = await callTool(worker, tool, args, { 'MCP-Protocol-Version': '2025-11-25' });
    assert.equal(r.isError, false, tool);
    check(r.structured, schemas[tool], tool);
  }
});

test('rest_route mode reaches the same route without the /wp-json/ prefix', async () => {
  const urls = [];
  const api = createStoreApi({ siteUrl: SITE, userAgent: 't', fetch: async (url) => (urls.push(url), new Response('[]')), restRoute: true });
  await api.get('/products?per_page=1&_fields=id', 60, null);
  await api.get('/products/7', 60, null);
  assert.deepEqual(urls, [`${SITE}/?rest_route=/wc/store/v1/products&per_page=1&_fields=id`, `${SITE}/?rest_route=/wc/store/v1/products/7`]);
  const { worker, store } = makeWorker({ catalog: { restRoute: true } });
  await callTool(worker, 'search_products', { query: 'sofa' });
  assert.equal(store.calls[0].url.searchParams.get('rest_route'), '/wc/store/v1/products');
});

test('cache policy: namespaced key, never cookies or private answers, never longer than the origin allows', async () => {
  const headers = (h) => new Response('[]', { headers: h });
  assert.equal(cacheTtl(headers({}), 60), 60);
  assert.equal(cacheTtl(headers({ 'Cache-Control': 'max-age=300' }), 60), 60);
  assert.equal(cacheTtl(headers({ 'Cache-Control': 'public, max-age=20' }), 60), 20);
  assert.equal(cacheTtl(headers({ 'Cache-Control': 'private, max-age=300' }), 60), 0);
  assert.equal(cacheTtl(headers({ 'Cache-Control': 'no-store' }), 60), 0);
  assert.equal(cacheTtl(headers({ 'Set-Cookie': 'woocommerce_session=1' }), 60), 0);

  const caches = mockCaches();
  const pending = [];
  const store = mockStore();
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches, log: () => {} });
  const call = () => worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'sofa' } } }) }), {}, { waitUntil: (p) => pending.push(p) });
  await call();
  await Promise.all(pending);
  const keys = [...caches.store.keys()];
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith(`${SITE}/__mcp-edge-cache/${CACHE_NAMESPACE}/wc-store-v1/products?`), keys[0]);
  assert.ok(!keys[0].startsWith(STORE), 'never the storefront API URL');
});

test('a failing cache never fails the request', async () => {
  const store = mockStore();
  const broken = { default: { match: async () => { throw new Error('cache down'); }, put: async () => { throw new Error('cache down'); } } };
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches: broken, log: () => {} });
  const res = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: {} } }) }), {}, { waitUntil() {} });
  assert.equal((await res.json()).result.isError, false);
});

test('identical concurrent requests share one upstream fetch', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let fetches = 0;
  const api = createStoreApi({
    siteUrl: SITE,
    userAgent: 't',
    fetch: async () => {
      fetches++;
      await gate;
      return new Response('[{"id":1}]', { headers: { 'X-WP-Total': '1' } });
    },
  });
  const a = api.get('/products?x=1', 60, null);
  const b = api.get('/products?x=1', 60, null);
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(fetches, 1);
  assert.deepEqual(ra.data, rb.data);
  await api.get('/products?x=1', 60, null);
  assert.equal(fetches, 2, 'no cache configured: a later request fetches again');
});
