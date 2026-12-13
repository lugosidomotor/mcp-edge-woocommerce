import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { listRoutes, routePatterns } from '../src/worker.mjs';
import { SUPPORTED_VERSIONS } from '../src/mcp.mjs';
import { VERSION } from '../src/version.mjs';
import { makeWorker, SITE } from './helpers.mjs';

const get = async (worker, path, init) => worker.fetch(new Request(`${SITE}${path}`, init), {}, {});

test('the served routes follow the config', () => {
  assert.deepEqual(listRoutes(exampleConfig), ['/llms.txt', '/llms-full.txt', '/.well-known/security.txt', '/.well-known/ucp', '/.well-known/mcp.json', '/mcp', '/mcp/', '/ucp/mcp', '/ucp/mcp/']);
  assert.ok(!listRoutes({ ...exampleConfig, ucp: { enabled: false } }).includes('/.well-known/ucp'), 'UCP can be switched off');
  const bare = { siteUrl: SITE, brand: 'Bare', currency: { code: 'EUR', minorUnit: 2 }, catalog: { source: 'live' } };
  assert.deepEqual(listRoutes(bare), ['/.well-known/mcp.json', '/mcp', '/mcp/']);
  const withCard = { ...exampleConfig, agentCard: { enabled: true } };
  assert.ok(listRoutes(withCard).includes('/.well-known/agent-card.json'));
});

test('route patterns end with a wildcard so query strings still match', () => {
  const patterns = routePatterns(exampleConfig);
  assert.deepEqual(patterns, [
    'shop.example.com/llms.txt*',
    'shop.example.com/llms-full.txt*',
    'shop.example.com/.well-known/security.txt*',
    'shop.example.com/.well-known/ucp*',
    'shop.example.com/.well-known/mcp.json*',
    'shop.example.com/mcp*',
    'shop.example.com/ucp/mcp*',
  ]);
  assert.equal(routePatterns(exampleConfig, 'www.example.org')[0], 'www.example.org/llms.txt*');
  const inExample = [...readFileSync(new URL('../wrangler.example.toml', import.meta.url), 'utf8').matchAll(/pattern = "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(inExample, patterns, 'wrangler.example.toml stays in sync');
});

test('requests with a query string are served; other paths sharing a prefix pass through', async () => {
  const { worker, store } = makeWorker();
  const doc = await get(worker, '/llms.txt?utm_source=chatgpt.com');
  assert.equal(doc.status, 200);
  assert.match(await doc.text(), /^# Example Living/);
  const rpc = await worker.fetch(new Request(`${SITE}/mcp?client=test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }), {}, {});
  assert.deepEqual((await rpc.json()).result, {});
  assert.equal(await (await get(worker, '/llms.txt.bak')).text(), 'origin:/llms.txt.bak');
  assert.equal(await (await get(worker, '/mcpanel/')).text(), 'origin:/mcpanel/');
  assert.equal(store.calls.length, 2);
});

test('llms.txt documents are rendered from the config', async () => {
  const { worker } = makeWorker();
  const res = await get(worker, '/llms.txt');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(await res.text(), /^# Example Living \(shop\.example\.com\)/);
  assert.match(await (await get(worker, '/llms-full.txt')).text(), /Last updated: 2026-12-13/);
});

test('security.txt follows RFC 9116', async () => {
  const { worker } = makeWorker();
  assert.equal(
    await (await get(worker, '/.well-known/security.txt')).text(),
    'Contact: mailto:security@example.com\nExpires: 2027-12-31T23:59:59.000Z\nPreferred-Languages: en, de\nCanonical: https://shop.example.com/.well-known/security.txt\n',
  );
});

test('mcp.json describes exactly what the server does', async () => {
  const { worker } = makeWorker();
  const mcp = await (await get(worker, '/.well-known/mcp.json')).json();
  assert.equal(mcp.transport.endpoint, 'https://shop.example.com/mcp');
  assert.deepEqual(mcp.protocolVersions, SUPPORTED_VERSIONS);
  assert.equal(mcp.transport.sessions, false);
  assert.deepEqual(mcp.tools.map((t) => t.name), ['search_products', 'get_product_details', 'list_categories', 'get_store_info']);
  assert.ok(mcp.tools.every((t) => t.readOnly === true));
});

test('no UCP manifest and no agent card unless explicitly enabled', async () => {
  const { worker } = makeWorker();
  assert.equal(await (await get(worker, '/.well-known/ucp')).text(), 'origin:/.well-known/ucp');
  assert.equal(await (await get(worker, '/.well-known/agent-card.json')).text(), 'origin:/.well-known/agent-card.json');
  const enabled = makeWorker({ agentCard: { enabled: true, organization: 'Example Living GmbH', links: { faq: `${SITE}/faq/` } } });
  const card = await (await get(enabled.worker, '/.well-known/agent-card.json')).json();
  assert.match(card.notice, /not an A2A/);
  assert.equal(card.version, VERSION);
  assert.equal(card.provider.organization, 'Example Living GmbH');
  assert.deepEqual(Object.keys(card.links), ['llms_txt', 'llms_full_txt', 'mcp_discovery', 'faq']);
  assert.equal(card.capabilities, undefined, 'no A2A capability claims');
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
  const { worker, store } = makeWorker();
  assert.equal(await (await get(worker, '/shop/')).text(), 'origin:/shop/');
  assert.equal(store.calls.length, 1);
});
