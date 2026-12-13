/**
 * Bounded, cached GET requests to the WooCommerce Store API, with the origin's health put first.
 *
 * - One upstream request per tool call. The callers send `_fields`, so a page of products carries only
 *   what the tools return.
 * - Every answer is validated and normalized by the caller's `transform` BEFORE it is cached, and the
 *   normalized result is what gets cached: a malformed answer is never stored, and cache hits need no
 *   re-formatting.
 * - One cache layer only: the Workers Cache API, under a versioned key namespace that never collides with
 *   the storefront's own URLs. Answers with Set-Cookie, `Vary: *` / `Vary: Cookie`, or `private`,
 *   `no-store`, `no-cache` are not cached; the TTL never exceeds the origin's remaining freshness
 *   (max-age minus Age). Cache failures never fail a request.
 * - Circuit breaker (per isolate): after 3 consecutive retryable failures (timeouts, network errors,
 *   408/429/5xx) uncached lookups are refused for 60 s, so an overloaded origin is not hammered further.
 *   Cache hits are still served. The first request after the pause probes the origin; one more failure
 *   reopens the circuit at once. Each isolate keeps its own state: this damps load, it is not a global
 *   concurrency limit.
 * - Every failure is classified, including timeouts while the body is still streaming. Only timeouts,
 *   network errors, 408/429 and 5xx are "retryable"; 400/404, oversized, unreadable or malformed answers
 *   are permanent errors.
 * - The Worker sends no cookies, so the store always answers with guest prices.
 * - No state is shared between requests apart from the breaker counters (no shared promises / I/O).
 */

export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const CACHE_NAMESPACE = 'v32';
export const BREAKER_THRESHOLD = 3;
export const BREAKER_COOLDOWN_MS = 60_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export class UpstreamError extends Error {
  constructor(message, { status = 0, code = null, retryable = false, retryAfter = null } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

/** A permanent "the store sent something we cannot use" error. */
export const unexpected = (problem) => new UpstreamError(`the store returned an unexpected response (${problem})`, { code: 'unexpected_response' });

/**
 * Reads a stream up to maxBytes. Returns {ok:false, tooLarge:true} (and cancels the stream) past the limit.
 * Read errors (aborted stream, timeout) propagate to the caller.
 */
export async function readBoundedText(stream, maxBytes) {
  if (!stream) {
    return { ok: true, text: '' };
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}

const retryableStatus = (status) => status === 408 || status === 429 || status >= 500;

function networkError(error, timeoutMs) {
  const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
  return new UpstreamError(timedOut ? `the store did not answer within ${timeoutMs / 1000} s` : 'the store could not be reached', { retryable: true, code: timedOut ? 'timeout' : 'network' });
}

async function describeErrorResponse(resp) {
  try {
    const body = await readBoundedText(resp.body, MAX_ERROR_BODY_BYTES);
    const json = body.ok ? JSON.parse(body.text) : null;
    return { code: typeof json?.code === 'string' ? json.code : null, message: typeof json?.message === 'string' ? json.message.slice(0, 200) : null };
  } catch {
    return { code: null, message: null };
  }
}

/**
 * Retry-After as seconds: delta-seconds or an HTTP date (RFC 9110). null when absent or unreadable.
 */
export function parseRetryAfter(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  if (!text) {
    return null;
  }
  if (/^\d+$/.test(text)) {
    return Number(text);
  }
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

/**
 * How long a response may be cached: 0 when the origin forbids it, else min(our TTL, remaining freshness).
 */
export function cacheTtl(resp, ttlSeconds) {
  if (resp.headers.has('Set-Cookie')) {
    return 0;
  }
  const vary = (resp.headers.get('Vary') || '').split(',').map((v) => v.trim().toLowerCase());
  if (vary.includes('*') || vary.includes('cookie')) {
    return 0;
  }
  const cc = (resp.headers.get('Cache-Control') || '').toLowerCase();
  if (/(?:^|[,\s])(private|no-store|no-cache)(?:$|[,\s=])/.test(cc)) {
    return 0;
  }
  const directive = (name) => {
    const m = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*"?(\\d+)"?`).exec(cc);
    return m ? Number(m[1]) : null;
  };
  const maxAge = directive('s-maxage') ?? directive('max-age');
  if (maxAge === null) {
    return ttlSeconds;
  }
  const age = Number(resp.headers.get('Age'));
  const remaining = maxAge - (Number.isFinite(age) && age > 0 ? age : 0);
  return Math.max(0, Math.min(ttlSeconds, remaining));
}

/**
 * The Store API URL for a path such as "/products?per_page=10". With restRoute the same WordPress REST route
 * is reached as "/?rest_route=/wc/store/v1/…" instead of "/wp-json/wc/store/v1/…".
 */
export function storeApiUrl(siteUrl, restRoute, pathAndQuery) {
  if (!restRoute) {
    return `${siteUrl}/wp-json/wc/store/v1${pathAndQuery}`;
  }
  const [path, query] = pathAndQuery.split('?');
  return `${siteUrl}/?rest_route=/wc/store/v1${path}${query ? `&${query}` : ''}`;
}

export function createStoreApi({
  siteUrl,
  userAgent,
  fetch: fetchImpl,
  caches: cachesImpl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  restRoute = false,
  now = () => Date.now(),
  breakerThreshold = BREAKER_THRESHOLD,
  breakerCooldownMs = BREAKER_COOLDOWN_MS,
}) {
  const cache = cachesImpl?.default ?? null;
  const breaker = { failures: 0, openUntil: 0, probing: false };

  const upstreamUrl = (pathAndQuery) => storeApiUrl(siteUrl, restRoute, pathAndQuery);
  const cacheKey = (pathAndQuery) => new Request(`${siteUrl}/__mcp-edge-cache/${CACHE_NAMESPACE}/wc-store-v1${pathAndQuery}`, { method: 'GET' });

  async function fromCache(key) {
    if (!cache) {
      return null;
    }
    try {
      const hit = await cache.match(key);
      if (!hit) {
        return null;
      }
      const entry = await hit.json();
      return { data: entry.data, total: entry.total ?? null, totalPages: entry.totalPages ?? null, cacheStatus: 'HIT' };
    } catch {
      return null; // a broken entry or a cache outage is a miss
    }
  }

  function toCache(key, entry, ttl, ctx) {
    if (!cache || ttl <= 0) {
      return;
    }
    let put;
    try {
      const body = JSON.stringify(entry);
      put = Promise.resolve(cache.put(key, new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}` } }))).catch(() => {});
    } catch {
      return;
    }
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(put);
    }
  }

  function guardCircuit() {
    const t = now();
    if (breaker.openUntil > t) {
      const wait = Math.ceil((breaker.openUntil - t) / 1000);
      throw new UpstreamError(`the store is overloaded; catalog lookups are paused for ${wait} s`, { retryable: true, retryAfter: wait, code: 'circuit_open' });
    }
    if (breaker.openUntil) {
      breaker.openUntil = 0;
      breaker.probing = true; // the first request after a pause probes the origin
    }
  }

  function recordOutcome(error) {
    if (!error) {
      breaker.failures = 0;
      breaker.probing = false;
      return;
    }
    if (!(error instanceof UpstreamError) || !error.retryable || error.code === 'invalid_json') {
      return; // a 4xx or a malformed answer says nothing about the origin's load
    }
    breaker.failures++;
    if (breaker.probing || breaker.failures >= breakerThreshold) {
      breaker.openUntil = now() + breakerCooldownMs;
      breaker.failures = 0;
      breaker.probing = false;
    }
  }

  async function fetchFresh(pathAndQuery, key, ttlSeconds, ctx, transform) {
    const signal = AbortSignal.timeout(timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(upstreamUrl(pathAndQuery), { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': userAgent }, signal });
    } catch (error) {
      throw networkError(error, timeoutMs);
    }

    if (!resp.ok) {
      const { code, message } = await describeErrorResponse(resp);
      const detail = [code, message].filter(Boolean).join(': ');
      throw new UpstreamError(`the store answered HTTP ${resp.status}${detail ? ` (${detail})` : ''}`, {
        status: resp.status,
        code,
        retryable: retryableStatus(resp.status),
        retryAfter: parseRetryAfter(resp.headers.get('Retry-After'), now()),
      });
    }

    let bounded;
    try {
      bounded = await readBoundedText(resp.body, maxBytes);
    } catch (error) {
      throw networkError(error, timeoutMs); // the connection broke or timed out while the body was streaming
    }
    if (!bounded.ok) {
      throw new UpstreamError(`the store response is larger than ${Math.round(maxBytes / 1024)} KB; ask for fewer results`, { code: 'response_too_large' });
    }
    let raw;
    try {
      raw = JSON.parse(bounded.text);
    } catch {
      throw new UpstreamError('the store returned a response that is not JSON', { code: 'invalid_json', retryable: true });
    }
    let data;
    try {
      data = transform(raw);
    } catch (error) {
      throw error instanceof UpstreamError ? error : unexpected(error?.message || 'malformed data');
    }

    const entry = { data, total: numberHeader(resp, 'X-WP-Total'), totalPages: numberHeader(resp, 'X-WP-TotalPages') };
    toCache(key, entry, cacheTtl(resp, ttlSeconds), ctx);
    return { ...entry, cacheStatus: 'MISS' };
  }

  /**
   * @param {string} pathAndQuery  e.g. "/products?per_page=10&_fields=…"
   * @param {number} ttlSeconds    upper bound for caching
   * @param {object} ctx           ExecutionContext (waitUntil for the cache write)
   * @param {(raw: any) => any} transform  validates and normalizes the answer; throw to reject it
   * @param {object} [trace]       receives { cache: 'HIT'|'MISS', upstreamMs } for the usage log
   */
  async function get(pathAndQuery, ttlSeconds = 60, ctx = null, transform = (raw) => raw, trace = null) {
    const key = cacheKey(pathAndQuery);
    const hit = await fromCache(key);
    if (trace) {
      trace.cache = hit ? 'HIT' : 'MISS';
    }
    if (hit) {
      return hit;
    }
    guardCircuit();
    const started = now();
    try {
      const result = await fetchFresh(pathAndQuery, key, ttlSeconds, ctx, transform);
      recordOutcome(null);
      return result;
    } catch (error) {
      recordOutcome(error);
      throw error;
    } finally {
      if (trace) {
        trace.upstreamMs = now() - started;
      }
    }
  }

  return { get, upstreamUrl, breaker };
}

export function numberHeader(resp, name) {
  const value = resp.headers.get(name);
  return value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
}
