/**
 * Test doubles: an in-memory WooCommerce Store API (enough of /products and /products/categories for the
 * tools) and the Cloudflare Cache API.
 */
import exampleConfig from '../store.config.example.mjs';
import { createWorker } from '../src/worker.mjs';

export const SITE = 'https://shop.example.com';

/** The example config in live mode (every tool call reads the Store API): the 3.x behaviour under test. */
export const liveConfig = { ...exampleConfig, catalog: { ...exampleConfig.catalog, source: 'live', mirror: undefined }, ucp: { enabled: false } };
export const STORE = `${SITE}/wp-json/wc/store/v1`;

export function product(id, name, priceMinor, extra = {}) {
  return {
    id,
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    sku: `SKU-${id}`,
    permalink: `${SITE}/product/${id}/`,
    prices: { price: String(priceMinor), regular_price: String(priceMinor), sale_price: String(priceMinor), currency_code: 'EUR', currency_minor_unit: 2 },
    on_sale: false,
    is_in_stock: true,
    is_purchasable: priceMinor > 0,
    short_description: '<p>Short &amp; sweet</p>',
    description: '<p>Long description</p>',
    categories: [{ id: 20, name: 'Sofas', slug: 'sofas' }],
    images: [{ src: `${SITE}/img/${id}.webp` }, { src: `${SITE}/img/${id}-2.webp` }],
    attributes: [{ name: 'Colour', terms: [{ name: 'Grey' }] }],
    ...extra,
  };
}

export const CATALOG = [
  product(1, 'Catalogue Only Armchair', 0, { is_purchasable: false }),
  product(2, 'Nordic Oak Table', 49900),
  product(3, 'Grey Sofa', 129900),
  product(4, 'Lamp Without Price', 0, { is_purchasable: false }),
  product(5, 'Hidden Purchasable Flag', 1999, { is_purchasable: false }),
  product(6, 'Velvet Chair', 15900, { is_in_stock: false }),
];

export const CATEGORIES = [
  { id: 15, name: 'Uncategorized', slug: 'uncategorized', parent: 0, count: 3, permalink: `${SITE}/c/uncategorized/` },
  { id: 20, name: 'Sofas', slug: 'sofas', parent: 0, count: 5, permalink: `${SITE}/c/sofas/` },
  { id: 21, name: 'Tables &amp; Desks', slug: 'tables', parent: 0, count: 9, permalink: '' },
  { id: 22, name: 'Empty', slug: 'empty', parent: 0, count: 0, permalink: `${SITE}/c/empty/` },
];

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

// Product visibility terms, as WooCommerce stores them: "catalog" products are excluded from search, "search"
// products from the catalog, "hidden" ones from both.
const EXCLUDED_FROM = { visible: [], catalog: ['search'], search: ['catalog'], hidden: ['catalog', 'search'] };
const excluded = (p, where) => EXCLUDED_FROM[p.visibility ?? 'visible'].includes(where);

/**
 * Store API double. Orders by popularity (total_sales, then id) or date only when the fixtures carry those
 * fields; filters by catalog_visibility like the Store API (NOT IN / AND on the visibility terms). Answers
 * the "/?rest_route=/wc/store/v1/…" form too. `stats.maxInFlight` tells whether requests overlapped.
 *
 * @param {object} [opts]
 * @param {(url: URL) => Response|Promise<Response>|undefined} [opts.override]  answer some requests differently
 */
export function mockStore({ products = CATALOG, categories = CATEGORIES, override } = {}) {
  const calls = [];
  let inFlight = 0;
  const stats = { maxInFlight: 0 };
  const fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    calls.push({ url, init });
    inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    try {
      await Promise.resolve();
      return await answer(url);
    } finally {
      inFlight--;
    }
  };
  const answer = async (requested) => {
    let url = requested;
    const route = requested.searchParams.get('rest_route');
    if (requested.pathname === '/' && route?.startsWith('/wc/store/v1')) {
      url = new URL(`${STORE}${route.slice('/wc/store/v1'.length)}`);
      requested.searchParams.forEach((value, key) => key !== 'rest_route' && url.searchParams.append(key, value));
    }
    if (!url.href.startsWith(STORE)) {
      return new Response(`origin:${url.pathname}`, { status: 200 });
    }
    const custom = override && (await override(url));
    if (custom) {
      return custom;
    }
    const path = url.pathname.slice(new URL(STORE).pathname.length);
    const q = url.searchParams;
    if (path === '/products') {
      let list = products;
      if (q.get('slug')) {
        list = list.filter((p) => p.slug === q.get('slug'));
      }
      if (q.get('search')) {
        list = list.filter((p) => p.name.toLowerCase().includes(q.get('search').toLowerCase()));
      }
      if (q.get('min_price')) {
        list = list.filter((p) => Number(p.prices.price) >= Number(q.get('min_price')));
      }
      if (q.get('max_price')) {
        list = list.filter((p) => Number(p.prices.price) <= Number(q.get('max_price')));
      }
      if (q.get('stock_status') === 'instock') {
        list = list.filter((p) => p.is_in_stock);
      }
      const visibility = q.get('catalog_visibility');
      if (visibility === 'catalog' || visibility === 'search') {
        list = list.filter((p) => !excluded(p, visibility));
      } else if (visibility === 'hidden') {
        list = list.filter((p) => excluded(p, 'catalog') && excluded(p, 'search'));
      }
      if (q.get('orderby') === 'popularity' && list.some((p) => p.total_sales !== undefined)) {
        list = [...list].sort((a, b) => (b.total_sales ?? 0) - (a.total_sales ?? 0) || b.id - a.id);
      }
      if (q.get('orderby') === 'date' && list.some((p) => p.date !== undefined)) {
        list = [...list].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')) || b.id - a.id);
      }
      if (q.get('orderby') === 'price') {
        list = [...list].sort((a, b) => (Number(a.prices.price) - Number(b.prices.price)) * (q.get('order') === 'desc' ? -1 : 1));
      }
      const perPage = Number(q.get('per_page') || 10);
      const page = Number(q.get('page') || 1);
      const pages = Math.ceil(list.length / perPage);
      return json(list.slice((page - 1) * perPage, page * perPage), 200, { 'X-WP-Total': String(list.length), 'X-WP-TotalPages': String(pages) });
    }
    const one = /^\/products\/(\d+)$/.exec(path);
    if (one) {
      const found = products.find((p) => p.id === Number(one[1]));
      return found ? json(found) : json({ code: 'woocommerce_rest_product_invalid_id', message: 'Invalid ID.', data: { status: 404 } }, 404);
    }
    if (path === '/products/categories') {
      const perPage = Number(q.get('per_page') || categories.length || 1); // like WP_Term_Query: no per_page = all
      const page = Number(q.get('page') || 1);
      return json(categories.slice((page - 1) * perPage, page * perPage), 200, { 'X-WP-Total': String(categories.length), 'X-WP-TotalPages': String(Math.ceil(categories.length / perPage)) });
    }
    return json({ code: 'rest_no_route', message: 'No route was found matching the URL and request method.' }, 404);
  };
  return { fetch, calls, stats, storeCalls: () => calls.filter((c) => c.url.href.startsWith(STORE)) };
}

export function mockCaches() {
  const store = new Map();
  return {
    store,
    default: {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put(request, response) {
        store.set(request.url, response.clone());
      },
    },
  };
}

export function makeWorker(configOverrides = {}, storeOpts = {}, deps = {}) {
  const store = mockStore(storeOpts);
  const logs = [];
  const config = { ...liveConfig, ...configOverrides, catalog: { ...liveConfig.catalog, ...configOverrides.catalog } };
  const worker = createWorker(config, { fetch: store.fetch, caches: null, log: (line) => logs.push(JSON.parse(line)), ...deps });
  return { worker, store, logs };
}

export async function post(worker, body, headers = {}) {
  const res = await worker.fetch(
    new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    {},
    {},
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export async function rpc(worker, method, params, { id = 1, headers = {} } = {}) {
  const body = { jsonrpc: '2.0', method, ...(id === null ? {} : { id }), ...(params === undefined ? {} : { params }) };
  return post(worker, body, headers);
}

/**
 * A stateless MCP 2026-07-28 request: version in _meta and headers, Mcp-Method / Mcp-Name set.
 */
export async function modern(worker, method, params = {}, { id = 1, headers = {} } = {}) {
  const body = { jsonrpc: '2.0', method, ...(id === null ? {} : { id }), params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, ...(params._meta ?? {}) } } };
  const base = { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(method === 'tools/call' ? { 'Mcp-Name': params.name } : {}) };
  return post(worker, body, { ...base, ...headers });
}

/**
 * Calls a tool and returns { isError, text, data, structured } (data = parsed JSON when the tool succeeded).
 */
export async function callTool(worker, name, args, headers = {}) {
  const { body } = await rpc(worker, 'tools/call', { name, ...(args === undefined ? {} : { arguments: args }) }, { headers });
  if (body.error) {
    return { rpcError: body.error };
  }
  const text = body.result.content[0].text;
  return { isError: body.result.isError, text, data: body.result.isError ? null : JSON.parse(text), structured: body.result.structuredContent };
}
