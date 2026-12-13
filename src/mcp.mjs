/**
 * MCP over Streamable HTTP (JSON responses only, no sessions, no SSE): JSON-RPC 2.0 on POST /mcp.
 *
 * Error reporting is uniform:
 *  - protocol problems (bad JSON, unknown method, unknown tool) → JSON-RPC errors
 *  - anything that goes wrong inside a tool call, including invalid arguments → a tool result with
 *    `isError: true` and a message the model can act on. "Please retry" is only said when retrying can
 *    actually help (timeouts, network errors, 429/5xx from the store).
 */
import { readBoundedText, UpstreamError } from './store-api.mjs';
import { ToolError } from './tools.mjs';
import { validateArgs } from './validate.mjs';
import { VERSION } from './version.mjs';

export const MAX_REQUEST_BYTES = 16 * 1024;
const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'];

export function createMcpHandler(cfg, tools, discoveryBody) {
  const toolList = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const instructions =
    cfg.server.instructions ?? `Read-only ${cfg.brand} catalog MCP server. Use ${tools.map((t) => t.name).join(', ')}. Prices are in ${cfg.currency.code}.`;

  const headers = (origin, cacheControl = 'no-store') => {
    const h = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin',
    };
    if (origin && cfg.allowedOrigins.has(origin)) {
      h['Access-Control-Allow-Origin'] = origin;
    }
    return h;
  };
  const ok = (id, result, origin) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers: headers(origin) });
  const fail = (id, code, message, status, origin) => new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }), { status, headers: headers(origin) });
  const toolResult = (id, text, isError, origin) => ok(id, { content: [{ type: 'text', text }], isError }, origin);

  async function callTool(id, params, origin, ctx) {
    const name = params?.name;
    const tool = tools.find((t) => t.name === name);
    if (!tool) {
      return fail(id, -32602, `Unknown tool: ${name}`, 200, origin);
    }
    const checked = validateArgs(tool.inputSchema, params.arguments);
    if (!checked.ok) {
      return toolResult(id, `Invalid arguments for ${name}: ${checked.errors.join('; ')}.`, true, origin);
    }
    try {
      const data = await tool.run(checked.value, ctx);
      return toolResult(id, JSON.stringify(data, null, 2), false, origin);
    } catch (error) {
      if (error instanceof ToolError) {
        return toolResult(id, error.message, true, origin);
      }
      if (error instanceof UpstreamError) {
        const text = error.retryable
          ? `Temporary error querying the catalog for ${name}: ${error.message}. Please retry.`
          : `The catalog could not answer ${name}: ${error.message}. Retrying the same request will not help.`;
        return toolResult(id, text, true, origin);
      }
      return toolResult(id, `Internal error in ${name}. Retrying the same request will not help.`, true, origin);
    }
  }

  return async function handleMcp(request, ctx) {
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      if (origin && !cfg.allowedOrigins.has(origin)) {
        return new Response('Forbidden origin', { status: 403, headers: { 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' } });
      }
      return new Response(null, { status: 204, headers: headers(origin) });
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers: headers(origin, 'public, max-age=300') });
    }
    if (request.method === 'GET') {
      return new Response(discoveryBody, { status: 200, headers: headers(origin, 'public, max-age=300') });
    }
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method not allowed.' } }), {
        status: 405,
        headers: { ...headers(origin), Allow: 'GET, HEAD, POST, OPTIONS' },
      });
    }

    // MCP transport security: browsers send Origin; only the store's own origins may call. Native clients send none.
    if (origin && !cfg.allowedOrigins.has(origin)) {
      return fail(null, -32600, 'Forbidden Origin header.', 403, null);
    }
    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return fail(null, -32600, 'Unsupported Media Type: expected application/json.', 415, origin);
    }
    const declared = request.headers.get('Content-Length');
    if (declared !== null && Number(declared) > MAX_REQUEST_BYTES) {
      return fail(null, -32600, 'Request body too large (max 16 KB).', 413, origin);
    }
    const body = await readBoundedText(request.body, MAX_REQUEST_BYTES);
    if (!body.ok) {
      return fail(null, -32600, 'Request body too large (max 16 KB).', 413, origin);
    }

    let msg;
    try {
      msg = JSON.parse(body.text);
    } catch {
      return fail(null, -32700, 'Parse error: invalid JSON.', 400, origin);
    }
    if (Array.isArray(msg)) {
      return fail(null, -32600, 'JSON-RPC batch arrays are not supported; send a single request object.', 400, origin);
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return fail(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.', 400, origin);
    }

    const { id, method } = msg;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'notifications/initialized' || (id === undefined && method.startsWith('notifications/'))) {
      return new Response(null, { status: 202, headers: headers(origin) });
    }
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_PROTOCOLS[0];
        return ok(
          id,
          {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: cfg.server.name, version: VERSION },
            instructions,
          },
          origin,
        );
      }
      case 'ping':
        return ok(id, {}, origin);
      case 'tools/list':
        return ok(id, { tools: toolList }, origin);
      case 'tools/call':
        return callTool(id, params, origin, ctx);
      default:
        return fail(id, -32601, `Method not found: ${method}`, 200, origin);
    }
  };
}
