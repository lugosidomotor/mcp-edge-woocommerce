/**
 * v3.2 origin protection: circuit breaker, normalize-before-cache, cache freshness rules, Retry-After dates,
 * stricter 2026-07-28 metadata.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { cacheTtl, CACHE_NAMESPACE, parseRetryAfter } from '../src/store-api.mjs';
import { createWorker } from '../src/worker.mjs';
import { CATALOG, callTool, makeWorker, mockCaches, mockStore, modern, post, product, rpc, SITE } from './helpers.mjs';

const call = (worker, name, args, ctx = {}) =>
  worker.fetch(
    new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
    {},
    ctx,
  ).then((r) => r.json());

test('circuit breaker: 3 retryable failures pause uncached lookups, then one probe decides', async () => {
  let clock = 1_000_000;
  let mode = 'timeout';
  const store = mockStore({
    override: () => {
      if (mode === 'timeout') {
        return Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' }));
      }
      if (mode === 'busy') {
        return new Response('busy', { status: 503 });
      }
      return undefined; // healthy
    },
  });
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches: null, log: () => {}, now: () => clock });
  for (let i = 0; i < 3; i++) {
    const r = await call(worker, 'search_products', { page: i + 1 });
    assert.match(r.result.content[0].text, /did not answer within 8 s/);
  }
  const paused = await call(worker, 'search_products', { page: 9 });
  assert.match(paused.result.content[0].text, /the store is overloaded; catalog lookups are paused for 60 s\. Please retry in 60 s\./);
  assert.equal(store.storeCalls().length, 3, 'no request reached the store while the circuit was open');

  clock += 60_000;
  mode = 'busy';
  const probe = await call(worker, 'search_products', { page: 10 });
  assert.match(probe.result.content[0].text, /HTTP 503/);
  assert.match((await call(worker, 'search_products', { page: 11 })).result.content[0].text, /paused for 60 s/, 'a failed probe reopens at once');
  assert.equal(store.storeCalls().length, 4);

  clock += 60_000;
  mode = 'ok';
  assert.equal((await call(worker, 'search_products', { page: 1 })).result.isError, false, 'a good probe closes the circuit');
  mode = 'busy';
  await call(worker, 'search_products', { page: 2 });
  assert.match((await call(worker, 'search_products', { page: 3 })).result.content[0].text, /HTTP 503/, 'counting starts again from zero');
});

test('circuit breaker ignores answers that say nothing about load (404, malformed)', async () => {
  const store = mockStore({ override: (url) => (url.pathname.endsWith('/products') ? new Response('{"oops":1}') : undefined) });
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches: null, log: () => {} });
  for (let i = 0; i < 4; i++) {
    await call(worker, 'search_products', { page: i + 1 });
    await call(worker, 'get_product_details', { id: 999 });
  }
  assert.equal(store.storeCalls().length, 8, 'never paused');
});

test('cache hits are still served while the circuit is open', async () => {
  let fail = false;
  const caches = mockCaches();
  const pending = [];
  const store = mockStore({ override: () => (fail ? new Response('down', { status: 502 }) : undefined) });
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches, log: () => {} });
  const ctx = { waitUntil: (p) => pending.push(p) };
  await call(worker, 'search_products', { query: 'sofa' }, ctx);
  await Promise.all(pending);
  fail = true;
  for (let i = 0; i < 3; i++) {
    await call(worker, 'search_products', { page: i + 2 }, ctx);
  }
  const cached = await call(worker, 'search_products', { query: 'sofa' }, ctx);
  assert.equal(cached.result.isError, false);
  assert.match((await call(worker, 'search_products', { page: 9 }, ctx)).result.content[0].text, /paused/);
});

test('a bad answer is rejected before caching – it is never stored', async () => {
  const caches = mockCaches();
  const pending = [];
  const broken = [product(1, 'Odd', 100, { prices: { price: '100', currency_minor_unit: 999, currency_code: 'EUR' } })];
  const store = mockStore({ products: broken });
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches, log: () => {} });
  const r = await call(worker, 'search_products', {}, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /unexpected response \(currency_minor_unit 999 is not 0–4\).*will not help/);
  assert.equal(caches.store.size, 0);
  for (const [bad, pattern] of [
    [{ name: null }, /has no name/],
    [{ prices: { price: 'abc', currency_minor_unit: 2 } }, /not an integer in minor units/],
    [{ prices: { price: '100', currency_minor_unit: 2, currency_code: 'euro' } }, /not an ISO 4217 code/],
    [{ prices: 'free' }, /prices is not an object/],
  ]) {
    const { worker: w } = makeWorker({}, { products: [product(1, 'X', 100, bad)] });
    const res = await callTool(w, 'get_product_details', { id: 1 });
    assert.equal(res.isError, true, JSON.stringify(bad));
    assert.match(res.text, pattern);
  }
});

test('the cache stores the normalized result and a hit needs no upstream call', async () => {
  const caches = mockCaches();
  const pending = [];
  const store = mockStore();
  const logs = [];
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches, log: (l) => logs.push(JSON.parse(l)) });
  const ctx = { waitUntil: (p) => pending.push(p) };
  const first = await call(worker, 'search_products', { query: 'oak' }, ctx);
  await Promise.all(pending);
  const [key, response] = [...caches.store.entries()][0];
  assert.ok(key.includes(`/__mcp-edge-cache/${CACHE_NAMESPACE}/`));
  const entry = await response.clone().json();
  assert.equal(entry.data[0].name, 'Nordic Oak Table');
  assert.equal(entry.data[0].purchasable, true, 'normalized product, not the raw Store API object');
  assert.equal(entry.data[0].prices, undefined);
  const second = await call(worker, 'search_products', { query: 'oak' }, ctx);
  assert.equal(store.storeCalls().length, 1);
  assert.deepEqual(second.result, first.result);
  assert.deepEqual(logs.map((l) => l.cache), ['MISS', 'HIT']);
  assert.equal(typeof logs[0].upstream_ms, 'number');
  assert.equal(logs[1].upstream_ms, undefined, 'no upstream time on a cache hit');
});

test('cache freshness follows the origin: Age, s-maxage, quoted values, Vary', () => {
  const ttl = (headers) => cacheTtl(new Response('[]', { headers }), 60);
  assert.equal(ttl({ 'Cache-Control': 'max-age=60', Age: '59' }), 1);
  assert.equal(ttl({ 'Cache-Control': 'max-age=30', Age: '45' }), 0);
  assert.equal(ttl({ 'Cache-Control': 'max-age="0"' }), 0);
  assert.equal(ttl({ 'Cache-Control': 'max-age=300, s-maxage=20' }), 20);
  assert.equal(ttl({ 'Cache-Control': 'public, max-age=300' }), 60);
  assert.equal(ttl({ Vary: '*' }), 0);
  assert.equal(ttl({ Vary: 'Accept-Encoding, Cookie' }), 0);
  assert.equal(ttl({ Vary: 'Origin, Accept-Encoding' }), 60, 'the Worker sends no Origin, so Vary: Origin is harmless');
  assert.equal(ttl({ 'Cache-Control': 'no-cache="Set-Cookie"' }), 0);
});

test('Retry-After accepts seconds and HTTP dates', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  assert.equal(parseRetryAfter('120', now), 120);
  assert.equal(parseRetryAfter('Sun, 13 Dec 2026 10:01:30 GMT', now), 90);
  assert.equal(parseRetryAfter('Sun, 13 Dec 2026 09:00:00 GMT', now), 0);
  assert.equal(parseRetryAfter('soon', now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test('a Retry-After date from the store reaches the agent as seconds', async () => {
  const at = new Date(Date.now() + 45_000).toUTCString();
  const { worker } = makeWorker({}, { override: () => new Response('slow', { status: 429, headers: { 'Retry-After': at } }) });
  const r = await callTool(worker, 'search_products', {});
  assert.match(r.text, /Please retry in (4[4-6]) s\./);
});

test('2026-07-28 requests need params._meta with the protocol version', async () => {
  const { worker } = makeWorker();
  const missing = await post(worker, { jsonrpc: '2.0', id: 1, method: 'server/discover' }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error.message, /params\._meta\["io\.modelcontextprotocol\/protocolVersion"\] is required/);
  const noCaps = await post(
    worker,
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' },
  );
  assert.equal(noCaps.status, 200, 'clientCapabilities is not enforced: no capability is required');
  assert.equal((await modern(worker, 'server/discover')).status, 200);
});

test('search pages are capped at 10 products', async () => {
  const many = Array.from({ length: 30 }, (_, i) => product(100 + i, `Chair ${i}`, 1000 + i));
  const { worker, store } = makeWorker({}, { products: [...CATALOG, ...many] });
  const r = await callTool(worker, 'search_products', { query: 'chair' });
  assert.equal(r.data.per_page, 10);
  assert.equal(store.storeCalls()[0].url.searchParams.get('per_page'), '10');
  assert.equal((await callTool(worker, 'search_products', { per_page: 11 })).isError, true);
  const listing = await rpc(worker, 'tools/list', undefined, { headers: { 'MCP-Protocol-Version': '2025-11-25' } });
  assert.match(listing.body.result.tools[0].inputSchema.properties.per_page.description, /1–10, default: 10/);
});
