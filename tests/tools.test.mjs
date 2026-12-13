import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, makeWorker, mockCaches, mockStore } from './helpers.mjs';
import exampleConfig from '../store.config.example.mjs';
import { createWorker } from '../src/worker.mjs';

// ---------------------------------------------------------------------------------------------------------
// Bug 1: zero-price, non-purchasable products were returned (first, when sorting by price ascending).
// ---------------------------------------------------------------------------------------------------------

test('search leaves out non-purchasable products, upstream and in the response', async () => {
  const { worker, store } = makeWorker({ catalog: { orderby: ['popularity', 'date', 'title', 'price'] } });
  const r = await callTool(worker, 'search_products', { orderby: 'price', order: 'asc' });
  assert.equal(r.isError, false);
  const sent = store.storeCalls()[0].url.searchParams;
  assert.equal(sent.get('min_price'), '1', 'zero-price products are filtered by the Store API, so totals stay right');
  assert.deepEqual(r.data.products.map((p) => p.id), [6, 2, 3], 'cheapest real product first');
  assert.ok(r.data.products.every((p) => p.purchasable === true));
  assert.equal(r.data.excluded_unpurchasable, 1, 'a priced product flagged is_purchasable=false is dropped and counted');
  assert.equal(r.data.products[0].price, 159, 'minor units converted with the store decimals');
});

test('a user min_price is converted to minor units and never drops below 1', async () => {
  const { worker, store } = makeWorker();
  await callTool(worker, 'search_products', { min_price: 100, max_price: '1299.00' });
  const sent = store.storeCalls()[0].url.searchParams;
  assert.equal(sent.get('min_price'), '10000');
  assert.equal(sent.get('max_price'), '129900');
  await callTool(worker, 'search_products', { min_price: 0 });
  assert.equal(store.storeCalls()[1].url.searchParams.get('min_price'), '1');
});

test('hideUnpurchasable: false keeps them, flagged as purchasable: false', async () => {
  const { worker, store } = makeWorker({ catalog: { hideUnpurchasable: false, orderby: ['popularity', 'date', 'title', 'price'] } });
  const r = await callTool(worker, 'search_products', { orderby: 'price', order: 'asc' });
  assert.equal(store.storeCalls()[0].url.searchParams.get('min_price'), null);
  assert.equal(r.data.products[0].purchasable, false);
  assert.equal(r.data.excluded_unpurchasable, undefined);
});

test('product details carry the purchasable flag', async () => {
  const { worker } = makeWorker();
  const r = await callTool(worker, 'get_product_details', { id: 1 });
  assert.equal(r.isError, false);
  assert.equal(r.data.purchasable, false);
  assert.equal((await callTool(worker, 'get_product_details', { id: 3 })).data.purchasable, true);
});

// ---------------------------------------------------------------------------------------------------------
// Bug 2: arguments were not validated server-side and every failure said "temporary, please retry".
// ---------------------------------------------------------------------------------------------------------

test('out-of-range and malformed arguments are rejected with a clear message, without an upstream call', async () => {
  const { worker, store } = makeWorker();
  const cases = [
    [{ per_page: 999 }, /per_page must be between 1 and 10 \(got 999\)/],
    [{ per_page: 'abc' }, /per_page must be an integer/],
    [{ page: 0 }, /page must be between 1 and 250/],
    [{ orderby: 'random' }, /orderby must be one of: popularity, date, title \(got/],
    [{ orderby: 'price' }, /orderby must be one of: popularity, date, title \(got "price"\)/],
    [{ max_price: 1e308 }, /max_price must be between 0 and 1000000000/],
    [{ in_stock_only: 'yes' }, /in_stock_only must be true or false/],
    [{ min_price: -5 }, /min_price must be between 0 and 1000000000 \(got -5\)/],
    [{ colour: 'red' }, /unknown argument "colour"/],
    [{ query: 'x'.repeat(101) }, /query must be at most 100 characters/],
  ];
  for (const [args, pattern] of cases) {
    const r = await callTool(worker, 'search_products', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, pattern);
    assert.match(r.text, /^Invalid arguments for search_products: /);
    assert.doesNotMatch(r.text, /retry/i, 'a validation error is not temporary');
  }
  assert.equal(store.storeCalls().length, 0);
});

test('every problem is listed at once, and lenient forms are accepted', async () => {
  const { worker } = makeWorker();
  const many = await callTool(worker, 'search_products', { per_page: 50, page: -1 });
  assert.match(many.text, /per_page must be between 1 and 10.*page must be between 1 and 250/);
  const lenient = await callTool(worker, 'search_products', { per_page: '5', in_stock_only: 'true', category: 20, query: null });
  assert.equal(lenient.isError, false, lenient.text);
  assert.equal(lenient.data.per_page, 5);
});

test('min_price above max_price is a tool error', async () => {
  const { worker } = makeWorker();
  const r = await callTool(worker, 'search_products', { min_price: 500, max_price: 100 });
  assert.equal(r.isError, true);
  assert.match(r.text, /min_price \(500\) must not be greater than max_price \(100\)/);
});

test('only real transient failures say "please retry"', async () => {
  const outcomes = [
    [() => new Response('busy', { status: 503 }), true, /HTTP 503/],
    [() => new Response('slow down', { status: 429 }), true, /HTTP 429/],
    [() => Promise.reject(new TypeError('network down')), true, /could not be reached/],
    [() => new Response(JSON.stringify({ code: 'rest_invalid_param', message: 'Invalid parameter(s): category' }), { status: 400 }), false, /HTTP 400 \(rest_invalid_param: Invalid parameter\(s\): category\)/],
    [() => new Response('<html>oops</html>', { status: 200 }), true, /not JSON/],
  ];
  for (const [answer, retryable, pattern] of outcomes) {
    const { worker } = makeWorker({}, { override: () => answer() });
    const r = await callTool(worker, 'search_products', { query: 'sofa' });
    assert.equal(r.isError, true);
    assert.match(r.text, pattern);
    assert.equal(/Please retry\./.test(r.text), retryable, r.text);
    if (!retryable) {
      assert.match(r.text, /Retrying the same request will not help/);
    }
  }
});

test('an oversized upstream response is a permanent error that suggests fewer results', async () => {
  const big = JSON.stringify([{ id: 1, name: 'x'.repeat(4096) }]);
  const { worker } = makeWorker({}, { override: () => new Response(big, { status: 200 }) }, { maxBytes: 1024 });
  const r = await callTool(worker, 'search_products', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /larger than 1 KB; ask for fewer results/);
  assert.doesNotMatch(r.text, /Please retry/);
});

test('a timeout is reported as temporary', async () => {
  const { worker } = makeWorker({}, { override: (url) => new Promise((resolve, reject) => setTimeout(() => reject(Object.assign(new Error('t'), { name: 'TimeoutError' })), 5)) }, { timeoutMs: 1000 });
  const r = await callTool(worker, 'search_products', {});
  assert.match(r.text, /did not answer within 1 s\. Please retry\./);
});

test('the Store API is asked only for the fields the tools return', async () => {
  const { worker, store } = makeWorker();
  await callTool(worker, 'search_products', { query: 'sofa' });
  await callTool(worker, 'get_product_details', { id: 2 });
  await callTool(worker, 'list_categories', {});
  const fields = store.storeCalls().map((c) => c.url.searchParams.get('_fields'));
  assert.match(fields[0], /^id,name,slug,.*,images\.0\.src$/);
  assert.ok(!fields[0].split(',').includes('description'), 'no long description in lists');
  assert.match(fields[1], /description,attributes,images\.1\.src/);
  assert.equal(fields[2], 'id,name,slug,parent,count,permalink');
});

// ---------------------------------------------------------------------------------------------------------
// Bug 3: get_product_details returned its error message with isError: false.
// ---------------------------------------------------------------------------------------------------------

test('get_product_details without id or slug is an error result', async () => {
  const { worker } = makeWorker();
  for (const args of [undefined, {}, { slug: '' }, { slug: '   ' }]) {
    const r = await callTool(worker, 'get_product_details', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(r.text, "Provide either a numeric 'id' or a product 'slug'.");
  }
});

test('unknown products are errors, not "temporary" failures', async () => {
  const { worker } = makeWorker();
  const byId = await callTool(worker, 'get_product_details', { id: 999 });
  assert.equal(byId.isError, true);
  assert.equal(byId.text, 'No product found with id 999.');
  const bySlug = await callTool(worker, 'get_product_details', { slug: 'no-such-thing' });
  assert.equal(bySlug.text, 'No product found with slug "no-such-thing".');
  const badSlug = await callTool(worker, 'get_product_details', { slug: 'ÁÉ!!' });
  assert.equal(badSlug.text, '"ÁÉ!!" is not a valid product slug.');
  const badId = await callTool(worker, 'get_product_details', { id: 'abc' });
  assert.match(badId.text, /Invalid arguments for get_product_details: id must be an integer/);
});

test('every tool reports invalid arguments the same way', async () => {
  const { worker } = makeWorker();
  for (const [name, args] of [['search_products', { nope: 1 }], ['get_product_details', { nope: 1 }], ['list_categories', { nope: 1 }], ['get_store_info', { nope: 1 }], ['get_store_info', { topic: 'secrets' }]]) {
    const r = await callTool(worker, name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, new RegExp(`^Invalid arguments for ${name}: `));
  }
});

test('an unknown tool stays a JSON-RPC error', async () => {
  const { worker } = makeWorker();
  const r = await callTool(worker, 'delete_everything', {});
  assert.deepEqual(r.rpcError, { code: -32602, message: 'Unknown tool: delete_everything' });
});

// ---------------------------------------------------------------------------------------------------------
// The rest of the tool behaviour.
// ---------------------------------------------------------------------------------------------------------

test('search maps arguments to Store API parameters', async () => {
  const { worker, store } = makeWorker();
  const r = await callTool(worker, 'search_products', { query: ' sofa ', category: 'Sofas!', in_stock_only: true, per_page: 3, page: 2, orderby: 'date' });
  const q = store.storeCalls()[0].url.searchParams;
  assert.equal(q.get('search'), 'sofa');
  assert.equal(q.get('category'), 'sofas');
  assert.equal(q.get('stock_status'), 'instock');
  assert.equal(q.get('per_page'), '3');
  assert.equal(q.get('page'), '2');
  assert.equal(q.get('orderby'), 'date');
  assert.equal(q.get('order'), 'desc');
  assert.equal(r.data.page, 2);
  const noCategory = await callTool(worker, 'search_products', { category: '!!!' });
  assert.equal(noCategory.text, 'category "!!!" is not a category ID or slug.');
});

test('a page past the end says so', async () => {
  const { worker } = makeWorker();
  const r = await callTool(worker, 'search_products', { page: 40 });
  assert.equal(r.data.returned, 0);
  assert.match(r.data.note, /Page 40 is past the last page \(1\)/);
  const none = await callTool(worker, 'search_products', { query: 'zzz' });
  assert.equal(none.data.note, 'No products match these filters.');
});

test('product summaries are clean', async () => {
  const { worker } = makeWorker();
  const p = (await callTool(worker, 'search_products', { query: 'grey' })).data.products[0];
  assert.deepEqual(Object.keys(p), ['id', 'name', 'slug', 'sku', 'url', 'price', 'regular_price', 'sale_price', 'currency', 'on_sale', 'in_stock', 'purchasable', 'short_description', 'categories', 'image']);
  assert.equal(p.short_description, 'Short & sweet');
  assert.equal(p.price, 1299);
  const full = (await callTool(worker, 'get_product_details', { slug: 'grey-sofa' })).data;
  assert.deepEqual(full.images, ['https://shop.example.com/img/3.webp', 'https://shop.example.com/img/3-2.webp']);
  assert.deepEqual(full.attributes, [{ name: 'Colour', terms: ['Grey'] }]);
});

test('list_categories: top level by default, paginated, hides empty and excluded categories', async () => {
  const { worker, store } = makeWorker();
  const top = await callTool(worker, 'list_categories', {});
  const q = store.storeCalls()[0].url.searchParams;
  assert.equal(q.get('parent'), '0', 'top-level categories when no search is given');
  assert.equal(q.get('page'), '1');
  assert.deepEqual(top.data.categories.map((c) => c.id), [20, 21], 'store order kept for stable paging');
  assert.equal(top.data.categories[1].name, 'Tables & Desks');
  assert.equal(top.data.categories[1].url, 'https://shop.example.com/product-category/tables/', 'fallback URL');
  assert.deepEqual([top.data.page, top.data.per_page, top.data.total, top.data.total_pages], [1, 25, 4, 1]);
  await callTool(worker, 'list_categories', { search: 'sofa', page: 2, per_page: 50 });
  const q2 = store.storeCalls()[1].url.searchParams;
  assert.equal(q2.get('parent'), null, 'a name search covers every level');
  assert.deepEqual([q2.get('search'), q2.get('page'), q2.get('per_page')], ['sofa', '2', '50']);
});

test('get_store_info topics come from the config; company is always included', async () => {
  const { worker } = makeWorker();
  const all = await callTool(worker, 'get_store_info', {});
  assert.deepEqual(Object.keys(all.data), ['company', 'showroom', 'shipping', 'payment', 'returns']);
  const one = await callTool(worker, 'get_store_info', { topic: 'shipping' });
  assert.deepEqual(Object.keys(one.data), ['company', 'shipping']);
});

test('no storeInfo → no get_store_info tool', async () => {
  const { worker } = makeWorker({ storeInfo: undefined });
  const r = await callTool(worker, 'get_store_info', {});
  assert.equal(r.rpcError.code, -32602);
});

test('Store API responses are cached at the edge', async () => {
  const store = mockStore();
  const caches = mockCaches();
  const pending = [];
  const worker = createWorker(exampleConfig, { fetch: store.fetch, caches });
  const ctx = { waitUntil: (p) => pending.push(p) };
  const call = (args) => worker.fetch(new Request('https://shop.example.com/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: args } }) }), {}, ctx);
  const first = JSON.parse((await (await call({ query: 'sofa' })).json()).result.content[0].text);
  await Promise.all(pending);
  const second = JSON.parse((await (await call({ query: 'sofa' })).json()).result.content[0].text);
  assert.equal(store.storeCalls().length, 1, 'second identical search served from cache');
  assert.deepEqual(second, first, 'totals survive the cache');
  await call({ query: 'oak' });
  assert.equal(store.storeCalls().length, 2);
});
