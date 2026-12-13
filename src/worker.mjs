/**
 * mcp-edge-woocommerce – a read-only MCP server and AI discovery files for a WooCommerce store,
 * running as a Cloudflare Worker on a handful of exact routes in front of the shop.
 *
 * The Worker should only be bound to the routes it serves (see `listRoutes`). Anything else that
 * reaches it is passed through to the origin unchanged.
 */
import { normalizeConfig } from './config.mjs';
import { buildDocuments } from './documents.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createStoreApi } from './store-api.mjs';
import { buildTools } from './tools.mjs';

const MCP_PATHS = ['/mcp', '/mcp/'];

function serveStatic(request, body, contentType) {
  const headers = (cacheControl) => ({
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'X-Content-Type-Options': 'nosniff',
  });
  switch (request.method) {
    case 'OPTIONS':
      return new Response(null, { status: 204, headers: headers('no-store') });
    case 'HEAD':
      return new Response(null, { status: 200, headers: headers('public, max-age=3600') });
    case 'GET':
      return new Response(body, { status: 200, headers: headers('public, max-age=3600') });
    default:
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD, OPTIONS', 'X-Content-Type-Options': 'nosniff' },
      });
  }
}

const SEARCH_TEXT_ARGS = ['query', 'sku', 'search', 'slug', 'category', 'id'];

/**
 * One JSON log line per tool call (Workers Logs / `wrangler tail`): tool, outcome, latency, filters used.
 * Search texts are only logged with `analytics.logQueries: true`. No IP addresses, no headers.
 */
function makeLogger(cfg, sink) {
  if (!cfg.analytics.log) {
    return () => {};
  }
  return ({ args, ...event }) => {
    const entry = { mcp_edge: 1, ...event };
    if (args) {
      entry.filters = Object.keys(args).filter((k) => !SEARCH_TEXT_ARGS.includes(k));
      if (cfg.analytics.logQueries) {
        for (const key of SEARCH_TEXT_ARGS) {
          if (args[key] !== undefined) {
            entry[key] = String(args[key]).slice(0, 100);
          }
        }
      }
    }
    sink(JSON.stringify(entry));
  };
}

function assemble(rawConfig, deps = {}) {
  const cfg = normalizeConfig(rawConfig);
  const fetchImpl = deps.fetch ?? ((...args) => fetch(...args));
  const cachesImpl = deps.caches !== undefined ? deps.caches : typeof caches === 'undefined' ? null : caches;
  const api = createStoreApi({
    siteUrl: cfg.siteUrl,
    userAgent: cfg.server.userAgent,
    fetch: fetchImpl,
    caches: cachesImpl,
    timeoutMs: deps.timeoutMs,
    maxBytes: deps.maxBytes,
    restRoute: cfg.catalog.restRoute,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.breakerThreshold ? { breakerThreshold: deps.breakerThreshold } : {}),
    ...(deps.breakerCooldownMs ? { breakerCooldownMs: deps.breakerCooldownMs } : {}),
  });
  const tools = buildTools(cfg, api);
  const docs = buildDocuments(cfg, tools);
  const log = makeLogger(cfg, deps.log ?? ((line) => console.log(line)));
  return { cfg, fetchImpl, tools, docs, mcp: createMcpHandler(cfg, tools, log) };
}

/**
 * @param {object} config  the store config (see store.config.example.mjs)
 * @param {object} [deps]  test seams: { fetch, caches, timeoutMs, maxBytes, log, now, breakerThreshold, breakerCooldownMs }
 * @returns {{fetch(request: Request, env: object, ctx: ExecutionContext): Promise<Response>}}
 */
export function createWorker(config, deps = {}) {
  const { fetchImpl, docs, mcp } = assemble(config, deps);
  return {
    async fetch(request, _env, ctx) {
      const { pathname } = new URL(request.url);
      if (MCP_PATHS.includes(pathname)) {
        return mcp(request, ctx);
      }
      const doc = docs.routes.get(pathname);
      if (doc) {
        return serveStatic(request, doc.body, doc.contentType);
      }
      return fetchImpl(request);
    },
  };
}

/**
 * The exact paths this config serves.
 */
export function listRoutes(config) {
  const { docs } = assemble(config, { fetch: () => Promise.reject(new Error('offline')), caches: null });
  return [...docs.routes.keys(), ...MCP_PATHS];
}

/**
 * Cloudflare route patterns for these paths on `host`. Route matching includes the query string, so an
 * exact pattern ("host/llms.txt") misses "host/llms.txt?utm_source=x" and the request falls through to the
 * origin. Every pattern therefore ends with "*"; "/mcp*" covers both "/mcp" and "/mcp/". Other paths that
 * happen to share a prefix (e.g. "/llms.txt.bak") reach the Worker too and are passed through untouched.
 */
export function routePatterns(config, host = new URL(normalizeConfig(config).siteUrl).hostname) {
  const paths = listRoutes(config).filter((path) => path !== '/mcp/');
  return paths.map((path) => `${host}${path}*`);
}
