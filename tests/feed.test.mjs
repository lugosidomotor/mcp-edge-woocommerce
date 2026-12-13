/**
 * Catalog mirror built from a product feed (catalog.source 'feed', the default): feed parsing, grouping of
 * variants, category matching, the change check, and the tools reading the copy.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { categoryIndex, decodeEntities, feedBuild, groupName, parseItem, parsePrice, readFeed } from '../src/feed.mjs';
import { createWorker } from '../src/worker.mjs';
import { createD1 } from './d1.mjs';
import { mockStore, SITE } from './helpers.mjs';

const FEED_URL = `${SITE}/wp-content/uploads/xml-feeds/facebook.xml`;
const T0 = Date.parse('2026-12-13T12:00:00Z');
const BUILD = 'Sun, 13 Dec 2026 03:20:58 +0000';
const MIN = 60_000;

const CATEGORIES = [
  { id: 1, name: 'Bútorok', slug: 'butor', parent: 0, count: 9, permalink: `${SITE}/product-category/butor/` },
  { id: 2, name: 'Matracok', slug: 'matracok', parent: 1, count: 4, permalink: `${SITE}/product-category/butor/matracok/` },
  { id: 3, name: 'Székek', slug: 'szekek', parent: 1, count: 3, permalink: `${SITE}/product-category/butor/szekek/` },
  { id: 4, name: 'Kárpitozott székek', slug: 'karpitozott-szekek', parent: 3, count: 1, permalink: `${SITE}/product-category/butor/szekek/karpitozott-szekek/` },
  { id: 5, name: 'Szerelvények &#8211; Lámpák', slug: 'szerelvenyek-lampak', parent: 1, count: 1, permalink: '' },
  { id: 6, name: 'Kaspók', slug: 'kaspok', parent: 0, count: 1, permalink: `${SITE}/product-category/kaspok/` },
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function item(f) {
  const tags = Object.entries(f).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).filter((x) => x !== undefined).map((x) => `      <g:${k}>${esc(x)}</g:${k}>`));
  return `    <item>\n${tags.join('\n')}\n    </item>`;
}

const mattress = (id, size, price) =>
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
    size,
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

export function feedXml({ build = BUILD, items = feedItems(), cut = false } = {}) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">
  <channel>
    <title>Shop – Meta Catalog Feed</title>
    <link>${SITE}/</link>
    <lastBuildDate>${build}</lastBuildDate>
${items.join('\n')}
  </channel>
</rss>
`;
  return cut ? xml.slice(0, xml.lastIndexOf('<item>') + 20) : xml;
}

/** Serves the feed (with or without Range support) and the Store API categories. */
function feedServer({ xml, range = true, status = 200, categoriesStatus = 200 }) {
  const state = { xml, range, status, categoriesStatus, feedRequests: [] };
  const store = mockStore({ products: [], categories: CATEGORIES, override: (url) => (state.categoriesStatus !== 200 && url.pathname.endsWith('/products/categories') ? new Response('busy', { status: state.categoriesStatus }) : undefined) });
  const fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === FEED_URL) {
      state.feedRequests.push(init.headers ?? {});
      if (state.status !== 200) {
        return new Response('error', { status: state.status });
      }
      const bytes = new TextEncoder().encode(state.xml);
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range ?? '');
      if (m && state.range) {
        return new Response(bytes.slice(Number(m[1]), Number(m[2]) + 1), { status: 206, headers: { 'Content-Range': `bytes ${m[1]}-${m[2]}/${bytes.length}` } });
      }
      // Deliver in small chunks so tags are split across reads.
      let offset = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.slice(offset, offset + 97));
          offset += 97;
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/xml' } });
    }
    return store.fetch(input, init);
  };
  return { fetch, store, state };
}

const feedConfig = (catalog = {}) => ({ ...exampleConfig, catalog: { ...exampleConfig.catalog, feed: { url: FEED_URL }, ...catalog } });

function setup({ xml = feedXml(), range, catalog, categoriesStatus, env = {} } = {}) {
  const server = feedServer({ xml, range, categoriesStatus });
  const db = createD1();
  const clock = { now: T0 };
  const logs = [];
  const worker = createWorker(feedConfig(catalog), { fetch: server.fetch, caches: null, now: () => clock.now, log: (line) => logs.push(JSON.parse(line)), sync: { pauseMs: 0 } });
  const fullEnv = { CATALOG_DB: db, ...env };
  return {
    server,
    db,
    clock,
    logs,
    worker,
    sync: () => worker.scheduled({}, fullEnv, {}),
    call: async (name, args = {}) => {
      const res = await worker.fetch(
        new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
        fullEnv,
        {},
      );
      const body = await res.json();
      const text = body.result.content[0].text;
      return { isError: body.result.isError, text, data: body.result.isError ? null : JSON.parse(text), structured: body.result.structuredContent };
    },
  };
}

const ids = (r) => r.data.products.map((p) => p.id);

// ---------------------------------------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------------------------------------

test('entities, CDATA, build date, prices', () => {
  assert.equal(decodeEntities('Bútorok &gt; Ágyak &amp; &#8211; &#x2013; <![CDATA[<b>x</b>]]> &unknown;'), 'Bútorok > Ágyak & – – <b>x</b> &unknown;');
  assert.equal(feedBuild('<rss><channel><lastBuildDate>Sun, 13 Dec 2026 03:20:58 +0000</lastBuildDate>'), 'Sun, 13 Dec 2026 03:20:58 +0000');
  assert.equal(feedBuild('<feed><updated>2026-12-13T03:20:58Z</updated>'), '2026-12-13T03:20:58Z');
  assert.equal(feedBuild('<rss><channel><title>x</title>'), null);
  assert.deepEqual(parsePrice('49900 HUF'), { amount: 49900, currency: 'HUF' });
  assert.deepEqual(parsePrice('129.90 EUR'), { amount: 129.9, currency: 'EUR' });
  assert.deepEqual(parsePrice('129,90 EUR'), { amount: 129.9, currency: 'EUR' });
  assert.equal(parsePrice('ask us'), null);
});

test('parseItem: g: and plain tags, repeated fields, Atom links', () => {
  const f = parseItem('<item><g:id>7</g:id><title>A &amp; B</title><g:additional_image_link>x</g:additional_image_link><g:additional_image_link>y</g:additional_image_link><g:shipping><g:country>HU</g:country></g:shipping></item>');
  assert.deepEqual(f.id, ['7']);
  assert.deepEqual(f.title, ['A & B']);
  assert.deepEqual(f.additional_image_link, ['x', 'y']);
  assert.deepEqual(parseItem('<entry><g:id>8</g:id><link rel="alternate" href="https://s/p/"/></entry>').link, ['https://s/p/']);
});

test('groupName recovers the parent name from variant titles', () => {
  assert.equal(groupName(['Nova HR matrac, H3 – 80x200 cm', 'Nova HR matrac, H3 – 90x200 cm']), 'Nova HR matrac, H3');
  assert.equal(groupName(['Szék – Kék', 'Szék – Kékes']), 'Szék', 'cut at a word boundary');
  assert.equal(groupName(['Szék Kék', 'Szék Kék']), 'Szék Kék', 'attributes already in the title');
  assert.equal(groupName(['Szék – 80 cm'], ['80 cm']), 'Szék', 'a single variant loses its attribute suffix');
  assert.equal(groupName(['Terra – kerti kaspó'], ['terrakotta']), 'Terra – kerti kaspó', 'not an attribute: kept');
  assert.equal(groupName(['Asztal, raktárról – 160+50x90, natúr tölgy'], ['160+50x90/natúr tölgy']), 'Asztal, raktárról', 'values joined by "/" in g:color');
  assert.equal(groupName(['Ab 1', 'Xy 2']), 'Ab 1', 'nothing in common: the first title');
});

test('categoryIndex: path (dash-insensitive), URL slug (renamed category), unique name', () => {
  const formatted = CATEGORIES.map((c) => ({ ...c, name: decodeEntities(c.name) }));
  const index = categoryIndex(formatted);
  assert.equal(index.resolve('Bútorok > Matracok', `${SITE}/shop/x/`), 2);
  assert.equal(index.resolve('Bútorok > Szerelvények - Lámpák', ''), 5);
  assert.equal(index.resolve('Bútorok > Székek > Régi kategórianév', `${SITE}/shop/butor/szekek/karpitozott-szekek/retro/`), 4);
  assert.equal(index.resolve('Valami > Kaspók', 'not a url'), 6);
  assert.equal(index.resolve('Ismeretlen', `${SITE}/shop/katalogus/`), null);
});

test('readFeed streams items across chunk boundaries and notices a cut-off feed', async () => {
  const chunks = (text, size) =>
    new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        for (let i = 0; i < bytes.length; i += size) {
          controller.enqueue(bytes.slice(i, i + size));
        }
        controller.close();
      },
    });
  const seen = [];
  const full = await readFeed(chunks(feedXml(), 7), (xml) => seen.push(parseItem(xml).id[0]));
  assert.deepEqual(seen, ['101', '501', '502', '503', '201', '301', '401']);
  assert.equal(full.complete, true);
  assert.equal(feedBuild(full.head), BUILD);
  const cut = await readFeed(chunks(feedXml({ cut: true }), 50), () => {});
  assert.equal(cut.complete, false);
  await assert.rejects(readFeed(chunks(feedXml(), 64), () => {}, { maxItems: 3 }), /more than 3 items/);
});

// ---------------------------------------------------------------------------------------------------------
// Sync and tools
// ---------------------------------------------------------------------------------------------------------

test('feed sync: variants grouped under the parent, categories matched, data time = feed build', async () => {
  const m = setup();
  const result = await m.sync();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.source, 'feed');
  assert.equal(result.offers, 7);
  assert.equal(result.products, 5, 'three mattress variants are one product');
  assert.equal(result.requests, 2, 'the whole feed (first sync: no Range check) + the category tree');
  assert.equal(result.data_as_of, new Date(Date.parse(BUILD)).toISOString());
  assert.deepEqual(result.warnings, ['1 product(s) without a matching store category']);

  const mattress = await m.call('get_product_details', { id: 500 });
  assert.equal(mattress.isError, false, mattress.text);
  const d = mattress.data;
  assert.equal(d.name, 'Nova HR matrac, H3');
  assert.equal(d.slug, 'nova-hr-matrac');
  assert.equal(d.url, `${SITE}/shop/butor/matracok/nova-hr-matrac/`);
  assert.equal(d.price, 53800);
  assert.deepEqual(d.price_range, { min: 53800, max: 89800 });
  assert.equal(d.currency, 'HUF');
  assert.equal(d.in_stock, true);
  assert.deepEqual(d.categories, [{ id: 2, name: 'Matracok', slug: 'matracok' }]);
  assert.deepEqual(
    d.variants.map((v) => [v.id, v.name, v.price, v.in_stock, v.attributes.size]),
    [
      [501, 'Nova HR matrac, H3 – 80x200 cm', 53800, true, '80x200 cm'],
      [502, 'Nova HR matrac, H3 – 90x200 cm', 54800, true, '90x200 cm'],
      [503, 'Nova HR matrac, H3 – 160x200 cm', 89800, false, '160x200 cm'],
    ],
  );
  assert.deepEqual(d.attributes, [
    { name: 'Size', terms: ['80x200 cm', '90x200 cm', '160x200 cm'] },
    { name: 'Brand', terms: ['Example Living'] },
  ]);
  assert.equal(d.data_as_of, result.data_as_of);
  assert.equal((await m.call('get_product_details', { id: 502 })).data.id, 500, 'a variant ID finds its product');
  assert.equal((await m.call('get_product_details', { slug: 'nova-hr-matrac' })).data.id, 500);

  const vase = (await m.call('get_product_details', { id: 101 })).data;
  assert.equal(vase.price, 44900);
  assert.equal(vase.regular_price, 49900);
  assert.equal(vase.on_sale, true);
  assert.equal(vase.sku, 'TERRA-90');
  assert.equal(vase.description, 'Nagyméretű padlóváza fagyálló polietilénből.');
  assert.equal(vase.images.length, 3);
  assert.equal(vase.variants, undefined);
  assert.deepEqual((await m.call('get_product_details', { id: 201 })).data.categories, [{ id: 4, name: 'Kárpitozott székek', slug: 'karpitozott-szekek' }]);
});

test('feed copy: default order newest first, filters, search over variants and attributes', async () => {
  const m = setup();
  await m.sync();
  const all = await m.call('search_products', {});
  assert.deepEqual(ids(all), [500, 301, 201, 101], 'by product ID, newest first; the free catalogue is not purchasable');
  assert.equal(all.data.total_matches, 4);
  assert.deepEqual(ids(await m.call('search_products', { query: '90x200' })), [500], 'variant titles are searched');
  assert.deepEqual(ids(await m.call('search_products', { query: 'TERRAKOTTA' })), [101], 'attribute values are searched');
  assert.deepEqual(ids(await m.call('search_products', { query: 'terra-90' })), [101], 'SKU (g:mpn) is searched');
  assert.deepEqual(ids(await m.call('search_products', { query: 'szek' })), [201], 'accent-insensitive');
  assert.deepEqual(ids(await m.call('search_products', { min_price: 60000 })), [500], 'price range overlap');
  assert.deepEqual(ids(await m.call('search_products', { max_price: 45000 })), [301, 201, 101], 'sale price counts');
  assert.deepEqual(ids(await m.call('search_products', { orderby: 'price', order: 'asc' })), [301, 201, 101, 500]);
  assert.deepEqual(ids(await m.call('search_products', { category: '1' })), [500, 301, 201], 'parent category includes subcategories');
  assert.deepEqual(ids(await m.call('search_products', { category: 'karpitozott-szekek' })), [201]);
  assert.deepEqual(ids(await m.call('search_products', { in_stock_only: true })), [500, 301, 101], 'available for order is not in stock');
  assert.deepEqual(ids(await m.call('search_products', { on_sale: true })), [101]);
  const cats = await m.call('list_categories', {});
  assert.deepEqual(cats.data.categories.map((c) => [c.name, c.count]), [['Bútorok', 3], ['Kaspók', 1]]);
  const sub = await m.call('list_categories', { parent: 1 });
  assert.deepEqual(sub.data.categories.map((c) => [c.name, c.count]), [['Matracok', 1], ['Székek', 1], ['Szerelvények – Lámpák', 1]], 'accent-folded name order');
});

test('a query ranks products whose own name matches first (default order only)', async () => {
  const items = [
    ...feedItems(),
    item({ id: 601, title: 'Matrachuzat 90x200', description: 'Huzat.', link: `${SITE}/shop/butor/matracok/huzat/`, image_link: `${SITE}/i.jpg`, availability: 'in stock', price: '9900 HUF', product_type: 'Bútorok > Matracok' }),
    item({ id: 602, title: 'Ágyneműtartó', description: 'x', link: `${SITE}/shop/butor/tarto/`, image_link: `${SITE}/i.jpg`, availability: 'in stock', price: '19900 HUF', product_type: 'Bútorok', color: 'matrac-szürke' }),
  ];
  const m = setup({ xml: feedXml({ items }) });
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', { query: 'matrac' })), [601, 500, 602], 'names first (newest first among them), then the attribute match');
  assert.deepEqual(ids(await m.call('search_products', { query: 'matrac', orderby: 'date' })), [602, 601, 500], 'an explicit sort is followed exactly');
});

test('the change check: an unchanged build costs one 8 KB request and no writes', async () => {
  const m = setup({ env: { SYNC_KEY: 'k3y' } });
  await m.sync();
  const writesBefore = m.db.log.filter((sql) => sql.startsWith('INSERT INTO products')).length;
  m.clock.now = T0 + 30 * MIN;
  const again = await m.sync();
  assert.deepEqual({ ok: again.ok, unchanged: again.unchanged, requests: again.requests }, { ok: true, unchanged: true, requests: 1 });
  const lastFeedRequest = m.server.state.feedRequests.at(-1);
  assert.equal(lastFeedRequest.Range, 'bytes=0-8191');
  assert.equal(lastFeedRequest['X-MCP-Edge-Sync'], 'k3y');
  assert.equal(m.db.log.filter((sql) => sql.startsWith('INSERT INTO products')).length, writesBefore);

  // A new build: the mattress 90x200 is gone, the vase got cheaper.
  m.clock.now = Date.parse('2026-12-13T14:05:00Z');
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 14:00:00 +0000', items: feedItems().filter((x) => !x.includes('<g:id>502<')).map((x) => x.replace('44900 HUF', '42900 HUF')) });
  const next = await m.sync();
  assert.equal(next.ok, true);
  assert.equal(next.requests, 3, 'Range check + full feed + category tree');
  assert.equal(next.changed, 2, 'the mattress (its variants) and the vase');
  assert.equal(next.data_as_of, '2026-12-13T14:00:00.000Z');
  const mattress = (await m.call('get_product_details', { id: 500 })).data;
  assert.deepEqual(mattress.variants.map((v) => v.id), [501, 503]);
  assert.equal((await m.call('get_product_details', { id: 101 })).data.price, 42900);
});

test('a server without Range support: the first answer is the whole feed', async () => {
  const m = setup({ range: false });
  await m.sync();
  m.server.state.xml = feedXml({ build: 'Mon, 14 Dec 2026 03:20:00 +0000' });
  m.clock.now = T0 + 30 * MIN;
  const result = await m.sync();
  assert.equal(result.ok, true);
  assert.equal(result.requests, 2, 'one feed download (not two) + the category tree');
});

test('removed products disappear; a cut-off feed removes nothing', async () => {
  const m = setup();
  await m.sync();
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 14:00:00 +0000', items: feedItems().filter((x) => !x.includes('<g:id>301<')) });
  const removed = await m.sync();
  assert.equal(removed.removed, 1);
  assert.equal((await m.call('get_product_details', { id: 301 })).isError, true);

  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 15:00:00 +0000', cut: true });
  const cut = await m.sync();
  assert.equal(cut.ok, true);
  assert.equal(cut.removed, 0);
  assert.ok(cut.warnings.includes('the feed was cut off before its end'));
  assert.equal((await m.call('get_product_details', { id: 101 })).isError, false);
});

test('items without a numeric id or price are skipped; nothing is removed then', async () => {
  const items = [...feedItems(), item({ id: 'sku-abc', title: 'Bad', price: '1 HUF', link: `${SITE}/x/` }), item({ id: 777, title: 'No price', link: `${SITE}/y/` })];
  const m = setup({ xml: feedXml({ items }) });
  const result = await m.sync();
  assert.equal(result.products, 5);
  assert.ok(result.warnings.includes('2 feed item(s) skipped: no numeric id / item_group_id, title or price'));
});

test('a busy store: the feed is still synced, with the previous category tree if there is one', async () => {
  const failing = setup({ categoriesStatus: 503 });
  const first = await failing.sync();
  assert.equal(first.ok, true);
  assert.match(first.warnings.join(' '), /category tree not refreshed \(\/products\/categories: the store answered HTTP 503\)/);
  assert.deepEqual((await failing.call('get_product_details', { id: 500 })).data.categories, [], 'no tree yet: no categories');

  const m = setup();
  await m.sync();
  m.server.state.categoriesStatus = 503;
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: feedItems().map((x) => x.replace('12900 HUF', '11900 HUF')) });
  const later = await m.sync();
  assert.equal(later.ok, true);
  assert.equal(later.categories_changed, false, 'previous tree kept');
  const lamp = (await m.call('get_product_details', { id: 301 })).data;
  assert.equal(lamp.price, 11900, 'the new feed data is in');
  assert.deepEqual(lamp.categories, [{ id: 5, name: 'Szerelvények – Lámpák', slug: 'szerelvenyek-lampak' }], 'matched against the previous tree');
});

test('a failing feed keeps the copy; the copy expires by the feed build time', async () => {
  const m = setup();
  await m.sync();
  m.server.state.status = 503;
  m.clock.now = T0 + 30 * MIN;
  const failed = await m.sync();
  assert.deepEqual({ ok: failed.ok, error: failed.error }, { ok: false, error: 'feed: the store answered HTTP 503' });
  assert.equal((await m.call('search_products', {})).isError, false);
  m.clock.now = Date.parse(BUILD) + 2161 * MIN;
  const stale = await m.call('search_products', {});
  assert.equal(stale.isError, true);
  assert.match(stale.text, /its data is 36 hours old/);
});

test('feed texts: no "live" claims, variants mentioned, no popularity sort', async () => {
  const m = setup();
  const doc = await (await m.worker.fetch(new Request(`${SITE}/.well-known/mcp.json`), {}, {})).json();
  assert.match(doc.description, /\(a copy of the store's product feed\)/);
  assert.doesNotMatch(JSON.stringify(doc), /live/i);
  const details = doc.tools.find((t) => t.name === 'get_product_details');
  assert.match(details.description, /including its variants with their own prices and stock/);
  const list = await m.worker.fetch(
    new Request(`${SITE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
    {},
    {},
  );
  const tools = (await list.json()).result.tools;
  assert.deepEqual(tools.find((t) => t.name === 'search_products').inputSchema.properties.orderby.enum, ['date', 'price', 'title']);
  assert.equal(normalizeConfig(feedConfig()).catalog.feedUrl, FEED_URL);
});
