/**
 * Bounded, cached GET requests to the WooCommerce Store API (/wp-json/wc/store/v1).
 *
 * - One upstream request per tool call; responses are kept in the Cloudflare edge cache.
 * - `_fields` is always sent by the callers, so a product list carries only what the tools return.
 *   Without it, 20 products with image srcsets can exceed 800 KB.
 * - Every failure is classified: only timeouts, network errors, 408/429 and 5xx are "retryable".
 *   A 400/404, an oversized or unreadable response is reported as a permanent error.
 */

export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export class UpstreamError extends Error {
  constructor(message, { status = 0, code = null, retryable = false } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Reads a stream up to maxBytes. Returns {ok:false, tooLarge:true} (and cancels the stream) past the limit.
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
        await reader.cancel();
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

async function describeErrorResponse(resp) {
  try {
    const body = await readBoundedText(resp.body, MAX_ERROR_BODY_BYTES);
    const json = body.ok ? JSON.parse(body.text) : null;
    return { code: typeof json?.code === 'string' ? json.code : null, message: typeof json?.message === 'string' ? json.message.slice(0, 200) : null };
  } catch {
    return { code: null, message: null };
  }
}

export function createStoreApi({ siteUrl, userAgent, fetch: fetchImpl, caches: cachesImpl = null, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES }) {
  const base = `${siteUrl}/wp-json/wc/store/v1`;
  const cache = cachesImpl?.default ?? null;

  async function get(pathAndQuery, ttlSeconds = 60, ctx = null) {
    const url = `${base}${pathAndQuery}`;
    const cacheKey = new Request(url, { method: 'GET' });

    if (cache) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        return { data: await cached.json(), total: numberHeader(cached, 'X-WP-Total'), totalPages: numberHeader(cached, 'X-WP-TotalPages'), cacheStatus: 'HIT' };
      }
    }

    let resp;
    try {
      resp = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': userAgent },
        signal: AbortSignal.timeout(timeoutMs),
        cf: { cacheTtl: ttlSeconds, cacheEverything: true },
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new UpstreamError(timedOut ? `the store did not answer within ${timeoutMs / 1000} s` : 'the store could not be reached', { retryable: true });
    }

    if (!resp.ok) {
      const { code, message } = await describeErrorResponse(resp);
      const detail = [code, message].filter(Boolean).join(': ');
      throw new UpstreamError(`the store answered HTTP ${resp.status}${detail ? ` (${detail})` : ''}`, { status: resp.status, code, retryable: retryableStatus(resp.status) });
    }

    const bounded = await readBoundedText(resp.body, maxBytes);
    if (!bounded.ok) {
      throw new UpstreamError(`the store response is larger than ${Math.round(maxBytes / 1024)} KB; ask for fewer results`, { code: 'response_too_large' });
    }
    let data;
    try {
      data = JSON.parse(bounded.text);
    } catch {
      throw new UpstreamError('the store returned a response that is not JSON', { code: 'invalid_json', retryable: true });
    }

    const total = resp.headers.get('X-WP-Total');
    const totalPages = resp.headers.get('X-WP-TotalPages');
    if (cache) {
      const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttlSeconds}` });
      if (total) {
        headers.set('X-WP-Total', total);
      }
      if (totalPages) {
        headers.set('X-WP-TotalPages', totalPages);
      }
      const put = cache.put(cacheKey, new Response(bounded.text, { status: 200, headers }));
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(put);
      } else {
        await put;
      }
    }
    return { data, total: total ? Number(total) : null, totalPages: totalPages ? Number(totalPages) : null, cacheStatus: 'MISS' };
  }

  return { base, get };
}

function numberHeader(resp, name) {
  const value = resp.headers.get(name);
  return value ? Number(value) : null;
}
