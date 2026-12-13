/**
 * mcp-edge-woocommerce – a read-only MCP server and AI discovery files for a WooCommerce store,
 * running as a Cloudflare Worker on a handful of exact routes in front of the shop.
 *
 * The Worker should only be bound to the routes it serves (see `listRoutes`). Anything else that
 * reaches it is passed through to the origin unchanged.
 *
 * With a catalog copy (catalog.source 'feed' or 'store-api'), the tools read D1 and the `scheduled` handler
 * (a cron trigger, see `npm run routes`) keeps it in sync with the store. The copy also serves the UCP catalog
 * endpoint (/ucp/mcp, profile at /.well-known/ucp) and, with an ADMIN_KEY secret, two operator endpoints:
 * POST /mcp/sync (run a sync now) and GET /mcp/status (freshness and sync health, for alerting).
 */
import { normalizeConfig } from './config.mjs';
import { buildDocuments } from './documents.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createMirror } from './mirror.mjs';
import { createSemantic } from './semantic.mjs';
import { createStoreApi } from './store-api.mjs';
import { syncCatalog } from './sync.mjs';
import { buildTools } from './tools.mjs';
import { buildUcpTools, UCP_PATHS } from './ucp.mjs';
import { VERSION } from './version.mjs';

const MCP_PATHS = ['/mcp', '/mcp/'];
const ADMIN_PATHS = { '/mcp/sync': 'POST', '/mcp/status': 'GET' };
const UCP_INSTRUCTIONS =
  'Universal Commerce Protocol (2026-08-25) catalog endpoint: search_catalog, lookup_catalog, get_product. Read-only; no cart or checkout – send buyers to the product URL. Every call needs arguments.meta["ucp-agent"].profile. Amounts are ISO 4217 minor units.';

/** Compares two strings in time independent of where they differ. */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map(async (v) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(v))))));
  let diff = 0;
  for (let i = 0; i < x.length; i++) {
    diff |= x[i] ^ y[i];
  }
  return diff === 0;
}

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
  const semantic = cfg.semantic.enabled ? (deps.semantic ?? createSemantic(cfg)) : null;
  const tools = buildTools(cfg, api, mirror, semantic);
  const ucpTools = cfg.ucp.enabled && mirror ? buildUcpTools(cfg, mirror) : [];
  const docs = buildDocuments(cfg, tools);
  const sink = deps.log ?? ((line) => console.log(line));
  const log = makeLogger(cfg, sink);
  const ucpMcp = ucpTools.length ? createMcpHandler({ ...cfg, server: { ...cfg.server, name: `${cfg.server.name}-ucp`, instructions: UCP_INSTRUCTIONS } }, ucpTools, log) : null;
  return { cfg, fetchImpl, tools, ucpTools, docs, sink, mirror, semantic, mcp: createMcpHandler(cfg, tools, log), ucpMcp };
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
  const { cfg, fetchImpl, docs, mcp, ucpMcp, sink, mirror, semantic } = assemble(config, deps);
  const now = deps.now ?? (() => Date.now());

  async function runSync(env) {
    const db = env?.[cfg.catalog.mirror.binding];
    const result = db
      ? await syncCatalog({ cfg, db, env, fetch: fetchImpl, semantic, ...(deps.now ? { now: deps.now } : {}), ...(deps.sync ?? {}) })
      : { ok: false, error: `D1 binding "${cfg.catalog.mirror.binding}" is missing` };
    sink(JSON.stringify({ mcp_edge: 1, event: 'catalog_sync', ...result }));
    return result;
  }

  async function admin(request, env, pathname) {
    const json = (status, body) => new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    if (!mirror || !env?.ADMIN_KEY) {
      return json(404, { error: 'not found' });
    }
    if (request.method !== ADMIN_PATHS[pathname]) {
      return json(405, { error: `use ${ADMIN_PATHS[pathname]}` });
    }
    if (!(await sameSecret(request.headers.get('Authorization') ?? '', `Bearer ${env.ADMIN_KEY}`))) {
      return json(401, { error: 'unauthorized' });
    }
    if (pathname === '/mcp/sync') {
      const result = await runSync(env);
      return json(result.ok ? 200 : result.skipped ? 409 : 502, result);
    }
    const meta = await mirror.status({ env });
    const dataAsOf = Number(meta.data_as_of) || null;
    const ageMinutes = dataAsOf ? Math.round((now() - dataAsOf) / 60_000) : null;
    const fresh = ageMinutes !== null && ageMinutes <= cfg.catalog.mirror.maxAgeMinutes;
    const failures = Number(meta.consecutive_failures ?? 0);
    const iso = (v) => (Number(v) ? new Date(Number(v)).toISOString() : null);
    let last = null;
    try {
      last = meta.last_result ? JSON.parse(meta.last_result) : null;
    } catch {
      last = null;
    }
    return json(200, {
      version: VERSION,
      source: cfg.catalog.source,
      healthy: fresh && failures < 2,
      fresh,
      data_as_of: iso(meta.data_as_of),
      age_minutes: ageMinutes,
      max_age_minutes: cfg.catalog.mirror.maxAgeMinutes,
      products: Number(meta.products ?? 0),
      checked_at: iso(meta.checked_at),
      last_success_at: iso(meta.last_success_at),
      last_attempt_at: iso(meta.last_attempt_at),
      consecutive_failures: failures,
      last_error: meta.last_error || null,
      feed_build: meta.feed_build || null,
      last_result: last,
    });
  }

  return {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (MCP_PATHS.includes(pathname)) {
        return mcp(request, runtime(env, ctx));
      }
      if (ucpMcp && UCP_PATHS.includes(pathname)) {
        return ucpMcp(request, runtime(env, ctx));
      }
      if (Object.hasOwn(ADMIN_PATHS, pathname)) {
        return admin(request, env, pathname);
      }
      const doc = docs.routes.get(pathname);
      if (doc) {
        return serveStatic(request, doc.body, doc.contentType);
      }
      return fetchImpl(request);
    },

    /** Cron trigger: refreshes the catalog mirror. One JSON log line per run. */
    async scheduled(_controller, env, _ctx) {
      return cfg.catalog.mirror.enabled ? runSync(env) : undefined;
    },
  };
}

/**
 * The exact paths this config serves.
 */
export function listRoutes(config) {
  const { docs, ucpMcp } = assemble(config, { fetch: () => Promise.reject(new Error('offline')), caches: null });
  return [...docs.routes.keys(), ...MCP_PATHS, ...(ucpMcp ? UCP_PATHS : [])];
}

/**
 * Cloudflare route patterns for these paths on `host`. Route matching includes the query string, so an
 * exact pattern ("host/llms.txt") misses "host/llms.txt?utm_source=x" and the request falls through to the
 * origin. Every pattern therefore ends with "*"; "/mcp*" covers both "/mcp" and "/mcp/". Other paths that
 * happen to share a prefix (e.g. "/llms.txt.bak") reach the Worker too and are passed through untouched.
 */
export function routePatterns(config, host = new URL(normalizeConfig(config).siteUrl).hostname) {
  const paths = listRoutes(config).filter((path) => path !== '/mcp/' && path !== '/ucp/mcp/');
  return paths.map((path) => `${host}${path}*`);
}
