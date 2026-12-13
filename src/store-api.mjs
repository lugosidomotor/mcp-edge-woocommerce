/**
 * Bounded, cached GET requests to the WooCommerce Store API.
 *
 * - One upstream request per tool call. The callers send `_fields`, so a page of products carries only
 *   what the tools return (20 products with image srcsets would otherwise exceed 800 KB).
 * - One cache layer only: the Workers Cache API, under a versioned key namespace that never collides with
 *   the storefront's own URLs. Only validated, successful, cookie-free, non-private responses are stored,
 *   for at most the origin's own max-age. Cache failures never fail a request.
 * - Concurrent identical requests in one isolate share a single upstream fetch (stampede damping).
 * - Every failure is classified, including timeouts while the body is still streaming: only timeouts,
 *   network errors, 408/429 and 5xx are "retryable". A 400/404, an oversized, unreadable or malformed
 *   response is a permanent error.
 * - The Worker sends no cookies, so the store always answers with guest prices.
 */

export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const CACHE_NAMESPACE = 'v31';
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
  return new UpstreamError(timedOut ? `the store did not answer within ${timeoutMs / 1000} s` : 'the store could not be reached', { retryable: true });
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
 * How long the response may be cached: 0 if the origin forbids it, else min(our TTL, origin max-age).
 */
export function cacheTtl(resp, ttlSeconds) {
  if (resp.headers.has('Set-Cookie')) {
    return 0;
  }
  const cc = (resp.headers.get('Cache-Control') || '').toLowerCase();
  if (/\b(private|no-store|no-cache)\b/.test(cc)) {
    return 0;
  }
  const maxAge = /\b(?:s-maxage|max-age)=(\d+)/.exec(cc);
  return maxAge ? Math.min(ttlSeconds, Number(maxAge[1])) : ttlSeconds;
}

export function createStoreApi({
  siteUrl,
  userAgent,
  fetch: fetchImpl,
  caches: cachesImpl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  restRoute = false,
}) {
  const cache = cachesImpl?.default ?? null;
  const inflight = new Map();

  // "?rest_route=" reaches the same WordPress REST route without the /wp-json/ prefix; useful when edge
  // rules (rate limits, blocks) on /wp-json/wc/store/ must not count the Worker's own requests.
  const upstreamUrl = (pathAndQuery) => {
    if (!restRoute) {
      return `${siteUrl}/wp-json/wc/store/v1${pathAndQuery}`;
    }
    const [path, query] = pathAndQuery.split('?');
    return `${siteUrl}/?rest_route=/wc/store/v1${path}${query ? `&${query}` : ''}`;
  };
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
      return { data: await hit.json(), total: numberHeader(hit, 'X-WP-Total'), totalPages: numberHeader(hit, 'X-WP-TotalPages'), cacheStatus: 'HIT' };
    } catch {
      return null; // a broken cache entry or cache outage is a miss
    }
  }

  function toCache(key, text, resp, ttl, ctx) {
    if (!cache || ttl <= 0) {
      return;
    }
    const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}` });
    for (const name of ['X-WP-Total', 'X-WP-TotalPages']) {
      const value = resp.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
    let put;
    try {
      put = Promise.resolve(cache.put(key, new Response(text, { status: 200, headers }))).catch(() => {});
    } catch {
      return;
    }
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(put);
    }
  }

  async function fetchFresh(pathAndQuery, key, ttlSeconds, ctx, validate) {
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
      const retryAfter = Number(resp.headers.get('Retry-After')) || null;
      throw new UpstreamError(`the store answered HTTP ${resp.status}${detail ? ` (${detail})` : ''}`, { status: resp.status, code, retryable: retryableStatus(resp.status), retryAfter });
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
    let data;
    try {
      data = JSON.parse(bounded.text);
    } catch {
      throw new UpstreamError('the store returned a response that is not JSON', { code: 'invalid_json', retryable: true });
    }
    const problem = validate(data);
    if (problem) {
      throw new UpstreamError(`the store returned an unexpected response (${problem})`, { code: 'unexpected_response' });
    }

    toCache(key, bounded.text, resp, cacheTtl(resp, ttlSeconds), ctx);
    return { data, total: numberHeader(resp, 'X-WP-Total'), totalPages: numberHeader(resp, 'X-WP-TotalPages'), cacheStatus: 'MISS' };
  }

  /**
   * @param {string} pathAndQuery  e.g. "/products?per_page=10&_fields=…"
   * @param {number} ttlSeconds    upper bound for caching
   * @param {object} ctx           ExecutionContext (waitUntil for the cache write)
   * @param {(data: any) => string|null} validate  returns a problem description, or null when the shape is right
   */
  async function get(pathAndQuery, ttlSeconds = 60, ctx = null, validate = () => null) {
    const key = cacheKey(pathAndQuery);
    const hit = await fromCache(key);
    if (hit) {
      return hit;
    }
    const pending = inflight.get(key.url);
    if (pending) {
      return pending;
    }
    const request = fetchFresh(pathAndQuery, key, ttlSeconds, ctx, validate).finally(() => inflight.delete(key.url));
    inflight.set(key.url, request);
    return request;
  }

  return { get, upstreamUrl };
}

function numberHeader(resp, name) {
  const value = resp.headers.get(name);
  return value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
}
