#!/usr/bin/env node
/**
 * Read-only smoke test against a deployed endpoint:
 *
 *   node scripts/smoke.mjs https://shop.example.com
 *
 * Checks the discovery documents, the MCP handshake, a real search, and that bad input is reported as a
 * non-retryable tool error. It sends a handful of requests and changes nothing.
 */
const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https:\/\//.test(base)) {
  console.error('Usage: node scripts/smoke.mjs https://shop.example.com');
  process.exit(1);
}

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` – ${detail}` : ''}`);
  if (!ok) {
    failures++;
  }
};

let id = 0;
async function rpc(method, params) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  return res.json();
}
async function tool(name, args) {
  const body = await rpc('tools/call', { name, arguments: args });
  if (body.error) {
    return { rpcError: body.error };
  }
  const text = body.result.content[0].text;
  return { isError: body.result.isError, text, data: body.result.isError ? null : JSON.parse(text) };
}

for (const path of ['/.well-known/mcp.json', '/.well-known/agent-card.json']) {
  const res = await fetch(base + path);
  check(res.ok && /json/.test(res.headers.get('content-type') || ''), `GET ${path}`, `HTTP ${res.status}`);
}

const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
check(Boolean(init.result?.serverInfo?.name), 'initialize', `${init.result?.serverInfo?.name} ${init.result?.serverInfo?.version}`);

const list = await rpc('tools/list');
const names = (list.result?.tools || []).map((t) => t.name);
check(names.includes('search_products') && names.includes('get_product_details'), 'tools/list', names.join(', '));

const cheapest = await tool('search_products', { orderby: 'price', order: 'asc', per_page: 5 });
check(cheapest.isError === false, 'search by price ascending', cheapest.isError ? cheapest.text : `${cheapest.data.total_matches} matches`);
if (cheapest.data) {
  const bad = cheapest.data.products.filter((p) => !p.purchasable || !(p.price > 0 || p.price_range?.max > 0));
  check(bad.length === 0, 'no zero-price / non-purchasable products', bad.map((p) => `${p.id}:${p.price}`).join(', ') || `first price ${cheapest.data.products[0]?.price}`);
}

const full = await tool('search_products', { per_page: 20 });
check(full.isError === false && full.data.returned > 0, 'per_page 20 works', full.isError ? full.text : `${full.data.returned} returned`);

const tooMany = await tool('search_products', { per_page: 999 });
check(tooMany.isError === true && /per_page must be between 1 and 20/.test(tooMany.text) && !/retry\./i.test(tooMany.text), 'per_page 999 → clear validation error', tooMany.text);

const noArgs = await tool('get_product_details', {});
check(noArgs.isError === true, 'get_product_details {} → isError: true', noArgs.text);

const missing = await tool('get_product_details', { id: 1 });
check(missing.isError === true && !/Please retry/.test(missing.text), 'unknown product id → non-retryable error', missing.text);

const unknown = await tool('no_such_tool', {});
check(unknown.rpcError?.code === -32602, 'unknown tool → JSON-RPC -32602');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
