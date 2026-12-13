import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeWorker, rpc, SITE } from './helpers.mjs';
import { VERSION } from '../src/version.mjs';

const post = (worker, body, headers = {}) =>
  worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }), {}, {});

test('initialize negotiates the protocol version and identifies the server', async () => {
  const { worker } = makeWorker();
  const r = await rpc(worker, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(r.body.result.protocolVersion, '2024-11-05');
  assert.deepEqual(r.body.result.serverInfo, { name: 'example-living-catalog-mcp', version: VERSION });
  assert.match(r.body.result.instructions, /Read-only Example Living catalog MCP server\. Use search_products, get_product_details, list_categories, get_store_info\. Prices are in EUR\./);
  const future = await rpc(worker, 'initialize', { protocolVersion: '2099-01-01' });
  assert.equal(future.body.result.protocolVersion, '2025-03-26');
});

test('tools/list publishes every tool with its schema', async () => {
  const { worker } = makeWorker();
  const { body } = await rpc(worker, 'tools/list');
  assert.deepEqual(body.result.tools.map((t) => t.name), ['search_products', 'get_product_details', 'list_categories', 'get_store_info']);
  const search = body.result.tools[0];
  assert.equal(search.inputSchema.properties.per_page.maximum, 20);
  assert.equal(search.inputSchema.additionalProperties, false);
  assert.match(search.inputSchema.properties.query.description, /in English or German or model name \(e\.g\. 'sofa', 'oak table', 'Nordic'\)/);
  assert.match(search.description, /left out/);
  assert.deepEqual(body.result.tools[3].inputSchema.properties.topic.enum, ['all', 'showroom', 'shipping', 'payment', 'returns']);
});

test('ping, notifications and unknown methods', async () => {
  const { worker } = makeWorker();
  assert.deepEqual((await rpc(worker, 'ping')).body.result, {});
  const note = await rpc(worker, 'notifications/initialized', undefined, { id: null });
  assert.equal(note.status, 202);
  assert.equal(note.body, null);
  const unknown = await rpc(worker, 'resources/list');
  assert.deepEqual(unknown.body.error, { code: -32601, message: 'Method not found: resources/list' });
});

test('malformed requests get JSON-RPC errors', async () => {
  const { worker } = makeWorker();
  const parse = await post(worker, '{nope');
  assert.equal(parse.status, 400);
  assert.equal((await parse.json()).error.code, -32700);
  const batch = await post(worker, '[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  assert.equal(batch.status, 400);
  assert.match((await batch.json()).error.message, /batch/);
  const invalid = await post(worker, '{"id":1,"method":"ping"}');
  assert.equal((await invalid.json()).error.code, -32600);
  const args = await rpc(worker, 'tools/call', { name: 'search_products', arguments: 'sofa' });
  assert.equal(args.body.result.isError, true);
  assert.match(args.body.result.content[0].text, /arguments must be a JSON object/);
});

test('transport guards: content type, body size, origin', async () => {
  const { worker } = makeWorker();
  const type = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' }), {}, {});
  assert.equal(type.status, 415);
  const declared = await post(worker, '{}', { 'Content-Length': String(17 * 1024) });
  assert.equal(declared.status, 413);
  const streamed = await post(worker, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(17 * 1024) }));
  assert.equal(streamed.status, 413);
  const foreign = await post(worker, '{"jsonrpc":"2.0","id":1,"method":"ping"}', { Origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('Access-Control-Allow-Origin'), null);
  const own = await post(worker, '{"jsonrpc":"2.0","id":1,"method":"ping"}', { Origin: 'https://www.shop.example.com' });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('Access-Control-Allow-Origin'), 'https://www.shop.example.com', 'www variant allowed by default');
});

test('GET, HEAD, OPTIONS and other methods on /mcp', async () => {
  const { worker } = makeWorker();
  const get = await worker.fetch(new Request(`${SITE}/mcp/`), {}, {});
  assert.equal(get.status, 200);
  assert.equal((await get.json()).name, 'example-living-catalog-mcp');
  assert.equal((await worker.fetch(new Request(`${SITE}/mcp`, { method: 'HEAD' }), {}, {})).status, 200);
  const preflight = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://shop.example.com' } }), {}, {});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://shop.example.com');
  const badPreflight = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), {}, {});
  assert.equal(badPreflight.status, 403);
  const del = await worker.fetch(new Request(`${SITE}/mcp`, { method: 'DELETE' }), {}, {});
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('Allow'), 'GET, HEAD, POST, OPTIONS');
});
