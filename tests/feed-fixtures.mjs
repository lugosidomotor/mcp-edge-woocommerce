/**
 * Shared fixtures for the feed-based catalog copy: a small Meta / Google feed (RSS, g: namespace), a server
 * that serves it (Range, ETag, redirects on demand) next to the Store API double, and a Worker wired to a
 * node:sqlite D1.
 */
import exampleConfig from '../store.config.example.mjs';
import { createWorker } from '../src/worker.mjs';
import { createD1 } from './d1.mjs';
import { mockStore, SITE } from './helpers.mjs';

export const FEED_URL = `${SITE}/wp-content/uploads/xml-feeds/facebook.xml`;
export const T0 = Date.parse('2026-12-13T12:00:00Z');
export const BUILD = 'Sun, 13 Dec 2026 03:20:58 +0000';
export const MIN = 60_000;

export const CATEGORIES = [
  { id: 1, name: 'Bútorok', slug: 'butor', parent: 0, count: 9, permalink: `${SITE}/product-category/butor/` },
  { id: 2, name: 'Matracok', slug: 'matracok', parent: 1, count: 4, permalink: `${SITE}/product-category/butor/matracok/` },
  { id: 3, name: 'Székek', slug: 'szekek', parent: 1, count: 3, permalink: `${SITE}/product-category/butor/szekek/` },
  { id: 4, name: 'Kárpitozott székek', slug: 'karpitozott-szekek', parent: 3, count: 1, permalink: `${SITE}/product-category/butor/szekek/karpitozott-szekek/` },
  { id: 5, name: 'Szerelvények &#8211; Lámpák', slug: 'szerelvenyek-lampak', parent: 1, count: 1, permalink: '' },
  { id: 6, name: 'Kaspók', slug: 'kaspok', parent: 0, count: 1, permalink: `${SITE}/product-category/kaspok/` },
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function item(f) {
  const tags = Object.entries(f).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).filter((x) => x !== undefined).map((x) => `      <g:${k}>${esc(x)}</g:${k}>`));
  return `    <item>\n${tags.join('\n')}\n    </item>`;
}

export const mattress = (id, size, price, extra = {}) =>
  item({
    id,
    item_group_id: 500,
    title: `Nova HR matrac, H3 – ${size}`,
    description: `Nova HR matrac ${size}. Hideghab matrac aloe vera huzattal.`,
    link: `${SITE}/shop/butor/matracok/nova-hr-matrac/?attribute_fekvofelulet=${encodeURIComponent(size)}`,
    image_link: `${SITE}/img/nova-${id}.jpg`,
    availability: id === 503 ? 'out of stock' : 'in stock',
    price: `${price} HUF`,
    brand: 'Example Living',
    product_type: 'Bútorok > Matracok',
    google_product_category: '2696',
    size,
    ...extra,
  });

export function feedItems() {
  return [
    item({
      id: 101,
      title: 'Terra padlóváza, 90 cm, terrakotta',
      description: 'Nagyméretű padlóváza <b>fagyálló</b> polietilénből.',
      link: `${SITE}/shop/kaspok/terra-padlovaza-90-cm/`,
      image_link: `${SITE}/img/terra.jpg`,
      additional_image_link: [`${SITE}/img/terra-2.jpg`, `${SITE}/img/terra-3.jpg`],
      availability: 'in stock',
      price: '49900 HUF',
      sale_price: '44900 HUF',
      brand: 'Example Living',
      product_type: 'Kaspók',
      color: 'terrakotta',
      mpn: 'TERRA-90',
    }),
    mattress(501, '80x200 cm', 53800),
    mattress(502, '90x200 cm', 54800),
    mattress(503, '160x200 cm', 89800),
    item({
      id: 201,
      title: 'Retro szék, bézs',
      description: 'Kárpitozott szék tölgy lábakkal.',
      link: `${SITE}/shop/butor/szekek/karpitozott-szekek/retro-szek/`,
      image_link: `${SITE}/img/retro.jpg`,
      availability: 'available for order',
      price: '39900 HUF',
      brand: 'Example Living',
      product_type: 'Bútorok > Székek > Régi kategórianév', // renamed in the shop since the feed was built
    }),
    item({
      id: 301,
      title: 'Fürdőszobai tükörlámpa',
      description: 'LED tükörlámpa.',
      link: `${SITE}/shop/butor/szerelvenyek-lampak/tukorlampa/`,
      image_link: `${SITE}/img/lampa.jpg`,
      availability: 'in stock',
      price: '12900 HUF',
      brand: 'Example Living',
      product_type: 'Bútorok > Szerelvények - Lámpák', // the store texturizes the dash: "&#8211;"
    }),
    item({
      id: 401,
      title: 'Ingyen katalógus',
      description: 'Nyomtatott katalógus.',
      link: `${SITE}/shop/katalogus/`,
      image_link: `${SITE}/img/katalogus.jpg`,
      availability: 'in stock',
      price: '0 HUF',
      product_type: 'Ismeretlen kategória',
    }),
  ];
}

/** The review's example: a sofa whose variants differ in colour, price and stock. */
export function sofaItems() {
  const sofa = (id, color, price, availability) =>
    item({
      id,
      item_group_id: 700,
      title: `Lounge kanapé – ${color}`,
      description: 'Háromszemélyes kanapé.',
      link: `${SITE}/shop/butor/lounge-kanape/?attribute_szin=${encodeURIComponent(color)}`,
      image_link: `${SITE}/img/lounge-${id}.jpg`,
      availability,
      price: `${price} HUF`,
      product_type: 'Bútorok',
      color,
    });
  return [sofa(701, 'Piros', 150000, 'in stock'), sofa(702, 'Kék', 250000, 'in stock'), sofa(703, 'Zöld', 100000, 'out of stock')];
}

export function feedXml({ build = BUILD, items = feedItems(), cut = false, prefix = 'g' } = {}) {
  let body = items.join('\n');
  if (prefix !== 'g') {
    body = body.replace(/<(\/?)g:/g, `<$1${prefix}:`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:${prefix}="http://base.google.com/ns/1.0" version="2.0">
  <channel>
    <title>Shop – Meta Catalog Feed</title>
    <link>${SITE}/</link>
    <lastBuildDate>${build}</lastBuildDate>
${body}
  </channel>
</rss>
`;
  return cut ? xml.slice(0, xml.lastIndexOf('<item>') + 20) : xml;
}

/** Serves the feed (Range / ETag / redirect on demand) and the Store API categories. */
export function feedServer({ xml, range = true, status = 200, categoriesStatus = 200 }) {
  const state = { xml, range, status, categoriesStatus, etag: null, redirect: null, feedUrls: [FEED_URL], feedRequests: [], allRequests: [], served: 0 };
  const store = mockStore({
    products: [],
    categories: CATEGORIES,
    override: (url) => (state.categoriesStatus !== 200 && url.pathname.endsWith('/products/categories') ? new Response('busy', { status: state.categoriesStatus }) : undefined),
  });
  const fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    state.allRequests.push({ url, init });
    if (state.feedUrls.includes(url)) {
      state.feedRequests.push(init.headers ?? {});
      if (state.redirect) {
        return new Response(null, { status: 301, headers: { Location: state.redirect } });
      }
      if (state.status !== 200) {
        return new Response('error', { status: state.status });
      }
      if (state.etag && init.headers?.['If-None-Match'] === state.etag) {
        return new Response(null, { status: 304 });
      }
      const bytes = new TextEncoder().encode(state.xml);
      const headers = state.etag ? { ETag: state.etag } : {};
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range ?? '');
      if (m && state.range) {
        return new Response(bytes.slice(Number(m[1]), Number(m[2]) + 1), { status: 206, headers: { ...headers, 'Content-Range': `bytes ${m[1]}-${m[2]}/${bytes.length}` } });
      }
      let offset = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.slice(offset, offset + 97)); // tags split across reads
          offset += 97;
          state.served += Math.min(97, bytes.length - offset + 97);
        },
      });
      return new Response(body, { status: 200, headers: { ...headers, 'Content-Type': 'application/xml' } });
    }
    return store.fetch(input, init);
  };
  return { fetch, store, state };
}

export const feedConfig = (catalog = {}, extra = {}) => ({
  ...exampleConfig,
  currency: { code: 'HUF', minorUnit: 0 },
  catalog: { ...exampleConfig.catalog, feed: { url: FEED_URL }, ...catalog },
  ...extra,
});

export function setup({ xml = feedXml(), range, catalog, extra, categoriesStatus, env = {}, deps = {} } = {}) {
  const server = feedServer({ xml, range, categoriesStatus });
  const db = createD1();
  const clock = { now: T0 };
  const logs = [];
  const worker = createWorker(feedConfig(catalog, extra), { fetch: server.fetch, caches: null, now: () => clock.now, log: (line) => logs.push(JSON.parse(line)), sync: { pauseMs: 0 }, ...deps });
  const fullEnv = { CATALOG_DB: db, ...env };
  const rpc = async (path, name, args, headers = {}) => {
    const res = await worker.fetch(
      new Request(`${SITE}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
      fullEnv,
      {},
    );
    const body = await res.json();
    if (body.error) {
      return { rpcError: body.error };
    }
    const text = body.result.content[0].text;
    return { isError: body.result.isError, text, data: body.result.isError ? null : JSON.parse(text), structured: body.result.structuredContent };
  };
  return {
    server,
    db,
    clock,
    logs,
    worker,
    env: fullEnv,
    sync: () => worker.scheduled({}, fullEnv, {}),
    call: (name, args = {}) => rpc('/mcp', name, args),
    ucp: (name, catalogArgs, meta = { 'ucp-agent': { profile: 'https://agent.example/profile.json' } }) => rpc('/ucp/mcp', name, { meta, catalog: catalogArgs }),
    http: (path, init = {}) => worker.fetch(new Request(`${SITE}${path}`, init), fullEnv, {}),
  };
}

export const ids = (r) => r.data.products.map((p) => p.id);
