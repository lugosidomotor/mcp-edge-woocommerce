import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { listRoutes } from '../src/worker.mjs';
import { VERSION } from '../src/version.mjs';
import { makeWorker, SITE } from './helpers.mjs';

const get = async (worker, path, init) => worker.fetch(new Request(`${SITE}${path}`, init), {}, {});

test('the served routes follow the config', () => {
  assert.deepEqual(listRoutes(exampleConfig), ['/llms.txt', '/llms-full.txt', '/.well-known/security.txt', '/.well-known/ucp', '/.well-known/agent-card.json', '/.well-known/mcp.json', '/mcp', '/mcp/']);
  const bare = { siteUrl: SITE, brand: 'Bare', currency: { code: 'EUR', minorUnit: 2 } };
  assert.deepEqual(listRoutes(bare), ['/.well-known/agent-card.json', '/.well-known/mcp.json', '/mcp', '/mcp/']);
});

test('llms.txt documents are rendered from the config', async () => {
  const { worker } = makeWorker();
  const res = await get(worker, '/llms.txt');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const text = await res.text();
  assert.match(text, /^# Example Living \(shop\.example\.com\)/);
  assert.match(await (await get(worker, '/llms-full.txt')).text(), /Last updated: 2026-12-13/);
});

test('security.txt follows RFC 9116', async () => {
  const { worker } = makeWorker();
  assert.equal(
    await (await get(worker, '/.well-known/security.txt')).text(),
    'Contact: mailto:security@example.com\nExpires: 2027-12-31T23:59:59.000Z\nPreferred-Languages: en, de\nCanonical: https://shop.example.com/.well-known/security.txt\n',
  );
});

test('UCP manifest, agent card and MCP discovery point at the right endpoints', async () => {
  const { worker } = makeWorker();
  const ucp = await (await get(worker, '/.well-known/ucp')).json();
  assert.equal(ucp.ucp.services['dev.ucp.shopping'].mcp.endpoint, 'https://shop.example.com/mcp');
  assert.equal(ucp.ucp.services['dev.ucp.shopping'].rest.catalog_products, 'https://shop.example.com/wp-json/wc/store/v1/products');
  assert.equal(ucp.merchant.legal_name, 'Example Living GmbH');

  const card = await (await get(worker, '/.well-known/agent-card.json')).json();
  assert.equal(card.mcpEndpoint, 'https://shop.example.com/mcp');
  assert.equal(card.version, VERSION);
  assert.equal(card.provider.organization, 'Example Living GmbH');
  assert.deepEqual(Object.keys(card.links), ['llms_txt', 'llms_full_txt', 'mcp_discovery', 'ucp_manifest', 'faq', 'contact']);
  assert.deepEqual(card.skills.map((s) => s.id), ['product-search', 'category-browse', 'store-info']);

  const mcp = await (await get(worker, '/.well-known/mcp.json')).json();
  assert.equal(mcp.transport.endpoint, 'https://shop.example.com/mcp');
  assert.deepEqual(mcp.tools.map((t) => t.name), ['search_products', 'get_product_details', 'list_categories', 'get_store_info']);
});

test('static documents answer HEAD and OPTIONS and refuse writes', async () => {
  const { worker } = makeWorker();
  const head = await get(worker, '/llms.txt', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await get(worker, '/llms.txt', { method: 'OPTIONS' })).status, 204);
  const post = await get(worker, '/llms.txt', { method: 'POST', body: 'x' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD, OPTIONS');
});

test('anything else passes through to the origin untouched', async () => {
  const { worker, store } = makeWorker({ ucp: undefined });
  assert.equal(await (await get(worker, '/shop/')).text(), 'origin:/shop/');
  assert.equal(await (await get(worker, '/.well-known/ucp')).text(), 'origin:/.well-known/ucp', 'a disabled document is not served');
  assert.equal(store.calls.length, 2);
});
