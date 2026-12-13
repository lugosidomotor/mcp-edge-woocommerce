#!/usr/bin/env node
/**
 * Read-only smoke test against a deployed endpoint:
 *
 *   node scripts/smoke.mjs https://shop.example.com [--missing-id 2147483647]
 *
 * About a dozen light requests: discovery, both MCP protocol eras, one search in the default order (never a
 * price-sorted one against a live-mode server – that Store API query can be very slow on some stores),
 * argument validation and error reporting. With a catalog copy (sources feed / store-api) it also reports
 * how old the copy's data is.
 * It changes nothing. Do not run it in a loop against a production shop.
 */
const args = process.argv.slice(2);
const base = (args.find((a) => /^https:\/\//.test(a)) || '').replace(/\/+$/, '');
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
if (!base) {
  console.error('Usage: node scripts/smoke.mjs https://shop.example.com [--missing-id <id that does not exist>]');
  process.exit(1);
}
const missingId = Number(option('--missing-id', '2147483647'));

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` – ${detail}` : ''}`);
  if (!ok) {
    failures++;
  }
};

let id = 0;
async function post(body, headers = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const rpc = (method, params, headers) => post({ jsonrpc: '2.0', id: ++id, method, params }, headers);
async function tool(name, toolArgs) {
  const { body } = await rpc('tools/call', { name, arguments: toolArgs }, { 'MCP-Protocol-Version': '2025-11-25' });
  if (body.error) {
    return { rpcError: body.error };
  }
  const text = body.result.content[0].text;
  return { isError: body.result.isError, text, data: body.result.structuredContent };
}

const meta = await fetch(`${base}/.well-known/mcp.json`);
check(meta.ok && /json/.test(meta.headers.get('content-type') || ''), 'GET /.well-known/mcp.json', `HTTP ${meta.status}`);
const discovery = meta.ok ? await meta.clone().json().catch(() => null) : null;
if (discovery?.ucp) {
  const ucp = await fetch(`${base}/.well-known/ucp`);
  const profile = ucp.ok ? await ucp.json().catch(() => null) : null;
  check(profile?.ucp?.version && profile.ucp.services?.['dev.ucp.shopping']?.[0]?.endpoint, 'GET /.well-known/ucp (UCP profile)', profile ? `version ${profile.ucp.version}` : `HTTP ${ucp.status}`);
}
const get = await fetch(`${base}/mcp`, { headers: { Accept: 'text/event-stream' } });
check(get.status === 405, 'GET /mcp → 405 (no SSE stream)', `HTTP ${get.status}`);

const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
check(init.body?.result?.protocolVersion === '2025-11-25', 'initialize (2025-11-25)', `${init.body?.result?.serverInfo?.name} ${init.body?.result?.serverInfo?.version}`);
const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
check(note.status === 202 && note.body === null, 'notification → 202, no body', `HTTP ${note.status}`);

const list = await rpc('tools/list', {}, { 'MCP-Protocol-Version': '2025-11-25' });
const tools = list.body?.result?.tools || [];
check(tools.some((t) => t.name === 'search_products') && tools.every((t) => t.annotations?.readOnlyHint === true), 'tools/list with read-only annotations', tools.map((t) => t.name).join(', '));

const discover = await post(
  { jsonrpc: '2.0', id: ++id, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } },
  { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' },
);
check(discover.body?.result?.resultType === 'complete', 'server/discover (2026-07-28)', (discover.body?.result?.supportedVersions || []).join(', '));

const search = await tool('search_products', { per_page: 10 });
check(search.isError === false && search.data?.returned > 0, 'search (default order, 10 per page)', search.isError ? search.text : `${search.data.returned} returned, ${search.data.total_matches} matches`);
if (search.data?.data_as_of) {
  const hours = (Date.now() - Date.parse(search.data.data_as_of)) / 3600e3;
  check(Number.isFinite(hours), 'catalog copy (D1)', `data as of ${search.data.data_as_of} (${hours.toFixed(1)} h old)`);
}
if (search.data) {
  const bad = search.data.products.filter((p) => !p.purchasable);
  check(bad.length === 0, 'no non-purchasable products', bad.map((p) => `${p.id}:${p.price}`).join(', '));
}

const tooMany = await tool('search_products', { per_page: 999 });
check(tooMany.isError === true && /per_page must be between 1 and 10/.test(tooMany.text) && !/Please retry/.test(tooMany.text), 'per_page 999 → validation error', tooMany.text);
const noArgs = await tool('get_product_details', {});
check(noArgs.isError === true, 'get_product_details {} → isError: true', noArgs.text);
const missing = await tool('get_product_details', { id: missingId });
check(missing.isError === true && !/Please retry/.test(missing.text), `unknown product id ${missingId} → non-retryable error`, missing.text);
const unknown = await tool('no_such_tool', {});
check(unknown.rpcError?.code === -32602, 'unknown tool → JSON-RPC -32602');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
