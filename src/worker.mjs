/**
 * mcp-edge-woocommerce – a read-only MCP server and AI discovery files for a WooCommerce store,
 * running as a Cloudflare Worker on a handful of exact routes in front of the shop.
 *
 * The Worker should only be bound to the routes it serves (see `listRoutes`). Anything else that
 * reaches it is passed through to the origin unchanged.
 *
 * With `catalog.mirror.enabled`, the tools read a D1 copy of the catalog and the `scheduled` handler (a
 * cron trigger, see `npm run routes`) keeps it in sync with the store.
 */
import { normalizeConfig } from './config.mjs';
import { buildDocuments } from './documents.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createMirror } from './mirror.mjs';
import { createStoreApi } from './store-api.mjs';
import { syncCatalog } from './sync.mjs';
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
  const mirror = cfg.catalog.mirror.enabled ? createMirror(cfg, deps.now ? { now: deps.now } : {}) : null;
  const tools = buildTools(cfg, api, mirror);
  const docs = buildDocuments(cfg, tools);
  const sink = deps.log ?? ((line) => console.log(line));
  const log = makeLogger(cfg, sink);
  return { cfg, fetchImpl, tools, docs, sink, mcp: createMcpHandler(cfg, tools, log) };
}

/** What a tool sees of the request: waitUntil for cache writes, env for the D1 binding. */
function runtime(env, ctx) {
  return {
    env: env ?? {},
    waitUntil: (promise) => {
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(promise);
      }
    },
  };
}

/**
 * @param {object} config  the store config (see store.config.example.mjs)
 * @param {object} [deps]  test seams: { fetch, caches, timeoutMs, maxBytes, log, now, breakerThreshold,
 *                         breakerCooldownMs, sync: { pauseMs, timeoutMs, maxBytes, deadlineMs } }
 * @returns {{fetch(request: Request, env: object, ctx: ExecutionContext): Promise<Response>,
 *            scheduled(controller: ScheduledController, env: object, ctx: ExecutionContext): Promise<object|undefined>}}
 */
export function createWorker(config, deps = {}) {
  const { cfg, fetchImpl, docs, mcp, sink } = assemble(config, deps);
  return {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (MCP_PATHS.includes(pathname)) {
        return mcp(request, runtime(env, ctx));
      }
      const doc = docs.routes.get(pathname);
      if (doc) {
        return serveStatic(request, doc.body, doc.contentType);
      }
      return fetchImpl(request);
    },

    /** Cron trigger: refreshes the catalog mirror. One JSON log line per run. */
    async scheduled(_controller, env, _ctx) {
      if (!cfg.catalog.mirror.enabled) {
        return undefined;
      }
      const db = env?.[cfg.catalog.mirror.binding];
      const result = db
        ? await syncCatalog({ cfg, db, env, fetch: fetchImpl, ...(deps.now ? { now: deps.now } : {}), ...(deps.sync ?? {}) })
        : { ok: false, error: `D1 binding "${cfg.catalog.mirror.binding}" is missing` };
      sink(JSON.stringify({ mcp_edge: 1, event: 'catalog_sync', ...result }));
      return result;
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
