/**
 * Catalog copy built from a product feed (catalog.source 'feed', the default): parsing, validation,
 * grouping, category matching, the change check, atomic publishing and the tools reading the copy.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeConfig } from '../src/config.mjs';
import { categoryIndex, decodeEntities, feedBuild, googlePrefix, groupName, parseItem, parsePrice, peekFeedBuild, readFeed, toOffer } from '../src/feed.mjs';
import { BUILD, CATEGORIES, FEED_URL, feedConfig, feedItems, feedXml, ids, item, MIN, setup, T0 } from './feed-fixtures.mjs';
import { SITE } from './helpers.mjs';

const HUF = normalizeConfig(feedConfig());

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

// ---------------------------------------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------------------------------------

test('entities, CDATA, build date, namespace prefix, prices', () => {
  assert.equal(decodeEntities('Bútorok &gt; Ágyak &amp; &#8211; &#x2013; <![CDATA[<b>x</b>]]> &unknown;'), 'Bútorok > Ágyak & – – <b>x</b> &unknown;');
  assert.equal(feedBuild('<rss><channel><lastBuildDate>Sun, 13 Dec 2026 03:20:58 +0000</lastBuildDate>'), 'Sun, 13 Dec 2026 03:20:58 +0000');
  assert.equal(feedBuild('<feed><updated>2026-12-13T03:20:58Z</updated>'), '2026-12-13T03:20:58Z');
  assert.equal(googlePrefix('<rss xmlns:google="http://base.google.com/ns/1.0">'), 'google');
  assert.equal(googlePrefix('<rss version="2.0">'), 'g');
  assert.deepEqual(parsePrice('49900 HUF'), { amount: 49900, currency: 'HUF' });
  assert.deepEqual(parsePrice('129,90 EUR'), { amount: 129.9, currency: 'EUR' });
  assert.equal(parsePrice('ask us'), null);
});

test('parseItem: prefixed and plain tags, repeated fields, other namespaces ignored, Atom links', () => {
  const f = parseItem('<item><g:id>7</g:id><title>A &amp; B</title><g:additional_image_link>x</g:additional_image_link><g:additional_image_link>y</g:additional_image_link><other:id>9</other:id></item>');
  assert.deepEqual(f.id, ['7']);
  assert.deepEqual(f.title, ['A & B']);
  assert.deepEqual(f.additional_image_link, ['x', 'y']);
  assert.deepEqual(parseItem('<item><google:id>8</google:id></item>', 'google').id, ['8']);
  assert.deepEqual(parseItem('<entry><g:id>8</g:id><link rel="alternate" href="https://s/p/"/></entry>').link, ['https://s/p/']);
});

test('toOffer: currency, sale window, unknown stock', () => {
  const base = { id: ['1'], title: ['T'], price: ['1000 HUF'] };
  assert.equal(toOffer({ ...base, price: ['10.00 EUR'] }, HUF).invalid, 'price in EUR, not HUF');
  assert.equal(toOffer({ ...base, sale_price: ['5.00 EUR'] }, HUF).invalid, 'unreadable sale price or another currency');
  assert.equal(toOffer({ ...base, price: ['free'] }, HUF).invalid, 'no readable price');
  assert.deepEqual(toOffer({ ...base, id: ['sku-1'] }, HUF), { invalid: 'no numeric id / item_group_id', group: null });
  assert.equal(toOffer(base, HUF).offer.stock, 'unknown', 'no availability is not "in stock"');
  assert.equal(toOffer({ ...base, availability: ['limited'] }, HUF).offer.stock, 'unknown');
  const now = Date.parse('2026-12-05T12:00:00Z');
  const sale = (window) => toOffer({ ...base, sale_price: ['800 HUF'], ...(window ? { sale_price_effective_date: [window] } : {}) }, HUF, now).offer;
  assert.equal(sale().current, 800, 'a sale without a window is active');
  assert.equal(sale('2026-12-01T00:00Z/2026-12-08T00:00Z').current, 800);
  assert.deepEqual(sale('2026-12-01T00:00Z/2026-12-08T00:00Z').boundaries, [Date.parse('2026-12-08T00:00Z')]);
  assert.equal(sale('2026-12-10T00:00Z/2026-12-20T00:00Z').current, 1000, 'a future sale is not active yet');
  assert.equal(sale('2026-11-01T00:00Z/2026-11-08T00:00Z').current, 1000, 'an ended sale is not active');
});

test('groupName recovers the parent name from variant titles', () => {
  assert.equal(groupName(['Nova HR matrac, H3 – 80x200 cm', 'Nova HR matrac, H3 – 90x200 cm']), 'Nova HR matrac, H3');
  assert.equal(groupName(['Szék – Kék', 'Szék – Kékes']), 'Szék', 'cut at a word boundary');
  assert.equal(groupName(['Szék Kék', 'Szék Kék']), 'Szék Kék', 'attributes already in the title');
  assert.equal(groupName(['Szék – 80 cm'], ['80 cm']), 'Szék', 'a single variant loses its attribute suffix');
  assert.equal(groupName(['Terra – kerti kaspó'], ['terrakotta']), 'Terra – kerti kaspó', 'not an attribute: kept');
  assert.equal(groupName(['Asztal, raktárról – 160+50x90, natúr tölgy'], ['160+50x90/natúr tölgy']), 'Asztal, raktárról', 'values joined by "/" in g:color');
});

test('categoryIndex: path (dash-insensitive), URL slug (renamed category), unique name', () => {
  const index = categoryIndex(CATEGORIES.map((c) => ({ ...c, name: decodeEntities(c.name) })));
  assert.equal(index.resolve('Bútorok > Matracok', `${SITE}/shop/x/`), 2);
  assert.equal(index.resolve('Bútorok > Szerelvények - Lámpák', ''), 5);
  assert.equal(index.resolve('Bútorok > Székek > Régi kategórianév', `${SITE}/shop/butor/szekek/karpitozott-szekek/retro/`), 4);
  assert.equal(index.resolve('Valami > Kaspók', 'not a url'), 6);
  assert.equal(index.resolve('Ismeretlen', `${SITE}/shop/katalogus/`), null);
  assert.equal(index.path(4), 'Bútorok > Székek > Kárpitozott székek');
});

test('readFeed: chunk boundaries, comments, "</item>" inside CDATA, cut-off feeds', async () => {
  const seen = [];
  const full = await readFeed(chunks(feedXml(), 7), (xml) => seen.push(parseItem(xml).id[0]));
  assert.deepEqual(seen, ['101', '501', '502', '503', '201', '301', '401']);
  assert.equal(full.complete, true);
  assert.equal(feedBuild(full.head), BUILD);
  assert.equal((await readFeed(chunks(feedXml({ cut: true }), 50), () => {})).complete, false);
  await assert.rejects(readFeed(chunks(feedXml(), 64), () => {}, { maxItems: 3 }), /more than 3 items/);

  const tricky = feedXml({ items: ['<!-- <item><g:id>999</g:id></item> -->', item({ id: 1, title: 'A', price: '1 HUF' }).replace('<g:title>A</g:title>', '<g:title><![CDATA[A </item> B]]></g:title>'), item({ id: 2, title: 'B', price: '2 HUF' })] });
  const titles = [];
  const r = await readFeed(chunks(tricky, 5), (xml) => titles.push(parseItem(xml).title[0]));
  assert.deepEqual(titles, ['A </item> B', 'B'], 'commented-out items ignored, CDATA kept whole');
  assert.equal(r.complete, true);
  const prefixed = [];
  await readFeed(chunks(feedXml({ prefix: 'google' }), 33), (xml, prefix) => prefixed.push(parseItem(xml, prefix).id[0]));
  assert.equal(prefixed.length, 7, 'any prefix bound to the Google namespace');
});

test('readFeed never throws anything but FeedError on garbage (fuzz)', async () => {
  const source = feedXml();
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  for (let i = 0; i < 200; i++) {
    let text = source;
    for (let k = 0; k < 5; k++) {
      const at = rand(text.length);
      text = text.slice(0, at) + ['<', '>', '</item>', '<![CDATA[', '<!--', '&', ''][rand(7)] + text.slice(at + rand(20));
    }
    try {
      let items = 0;
      const r = await readFeed(chunks(text, 1 + rand(200)), (xml, prefix) => {
        items++;
        const fields = parseItem(xml, prefix);
        assert.ok((fields.id?.length ?? 0) <= 1, 'an item never carries two products');
        toOffer(fields, HUF);
      });
      assert.equal(typeof r.complete, 'boolean');
      assert.ok(items <= (text.match(/<item[\s>]/g) ?? []).length);
    } catch (error) {
      assert.equal(error.name, 'FeedError', String(error));
    }
  }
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

  const d = (await m.call('get_product_details', { id: 500 })).data;
  assert.equal(d.name, 'Nova HR matrac, H3');
  assert.equal(d.slug, 'nova-hr-matrac');
  assert.equal(d.url, `${SITE}/shop/butor/matracok/nova-hr-matrac/`);
  assert.deepEqual([d.price, d.price_range, d.currency, d.stock_status], [53800, { min: 53800, max: 89800 }, 'HUF', 'instock']);
  assert.deepEqual(d.categories, [{ id: 2, name: 'Matracok', slug: 'matracok' }]);
  assert.deepEqual(
    d.variants.map((v) => [v.id, v.price, v.stock_status, v.attributes.size]),
    [
      [501, 53800, 'instock', '80x200 cm'],
      [502, 54800, 'instock', '90x200 cm'],
      [503, 89800, 'outofstock', '160x200 cm'],
    ],
  );
  assert.equal((await m.call('get_product_details', { id: 502 })).data.id, 500, 'a variant ID finds its product');
  const vase = (await m.call('get_product_details', { id: 101 })).data;
  assert.deepEqual([vase.price, vase.regular_price, vase.on_sale, vase.sku], [44900, 49900, true, 'TERRA-90']);
  const chair = (await m.call('get_product_details', { id: 201 })).data;
  assert.deepEqual([chair.stock_status, chair.in_stock], ['onbackorder', true]);
  assert.deepEqual(chair.categories, [{ id: 4, name: 'Kárpitozott székek', slug: 'karpitozott-szekek' }]);
});

test('feed copy: default order newest first, filters, search over variants and attributes', async () => {
  const m = setup();
  await m.sync();
  assert.deepEqual(ids(await m.call('search_products', {})), [500, 301, 201, 101], 'by product ID, newest first; the free catalogue is not purchasable');
  assert.deepEqual(ids(await m.call('search_products', { query: '90x200' })), [500], 'variant titles are searched');
  assert.deepEqual(ids(await m.call('search_products', { query: 'TERRAKOTTA' })), [101]);
  assert.deepEqual(ids(await m.call('search_products', { query: 'terra-90' })), [101], 'SKU (g:mpn) is searched');
  assert.deepEqual(ids(await m.call('search_products', { min_price: 60000 })), [500], 'only the 160x200 variant reaches it');
  assert.deepEqual(ids(await m.call('search_products', { min_price: 60000, in_stock_only: true })), [], 'that variant is out of stock: no match');
  assert.deepEqual(ids(await m.call('search_products', { max_price: 45000 })), [301, 201, 101], 'the sale price counts');
  assert.deepEqual(ids(await m.call('search_products', { category: '1' })), [500, 301, 201]);
  assert.deepEqual(ids(await m.call('search_products', { in_stock_only: true })), [500, 301, 101], 'available for order is not in stock');
  const sized = await m.call('search_products', { size: '90x200' });
  assert.deepEqual(sized.data.products[0].matching_variant_ids, [502]);
  const cats = await m.call('list_categories', {});
  assert.deepEqual(cats.data.categories.map((c) => [c.name, c.count]), [['Bútorok', 3], ['Kaspók', 1]]);
});

test('the change check: an unchanged build costs one 8 KB request and no writes; ETag 304 too', async () => {
  const m = setup({ env: { SYNC_KEY: 'k3y' } });
  await m.sync();
  m.clock.now = T0 + 30 * MIN;
  const again = await m.sync();
  assert.deepEqual({ ok: again.ok, unchanged: again.unchanged, requests: again.requests }, { ok: true, unchanged: true, requests: 1 });
  const head = m.server.state.feedRequests.at(-1);
  assert.equal(head.Range, 'bytes=0-8191');
  assert.equal(head['X-MCP-Edge-Sync'], 'k3y');

  m.clock.now = Date.parse('2026-12-13T14:05:00Z');
  m.server.state.etag = '"v2"';
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 14:00:00 +0000', items: feedItems().filter((x) => !x.includes('<g:id>502<')).map((x) => x.replace('44900 HUF', '42900 HUF')) });
  const next = await m.sync();
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.requests, 3, 'Range check + full feed + category tree');
  assert.equal(next.changed, 2, 'the mattress (its variants) and the vase');
  assert.equal(next.price_changes, 1, 'the vase: 44 900 → 42 900');
  assert.deepEqual((await m.call('get_product_details', { id: 500 })).data.variants.map((v) => v.id), [501, 503]);
  const conditional = await m.sync();
  assert.equal(conditional.unchanged, true);
  assert.equal(m.server.state.feedRequests.at(-1)['If-None-Match'], '"v2"', 'the stored ETag is sent');
});

test('a server without Range support: the first answer is the whole feed', async () => {
  const m = setup({ range: false });
  const first = await m.sync();
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: feedItems().map((x) => x.replace('12900 HUF', '11900 HUF')) });
  const result = await m.sync();
  assert.equal(result.ok, true);
  assert.equal(result.requests, 2, 'one feed download (not two) + the category tree');
  assert.equal(result.products, first.products, 'the start read for the build check is parsed too');
  assert.equal((await m.call('get_product_details', { id: 301 })).data.price, 11900);
});

test('a server that ignores Range: an unchanged build is recognised from the first KB and the rest is not downloaded', async () => {
  const m = setup({ range: false });
  await m.sync();
  const size = new TextEncoder().encode(m.server.state.xml).length;
  m.server.state.served = 0;
  m.clock.now = T0 + 30 * MIN;
  const again = await m.sync();
  assert.deepEqual({ ok: again.ok, unchanged: again.unchanged, requests: again.requests }, { ok: true, unchanged: true, requests: 1 });
  assert.ok(m.server.state.served < 1024 && m.server.state.served < size / 2, `served ${m.server.state.served} of ${size} bytes`);
  assert.equal(m.server.state.feedRequests.at(-1).Range, 'bytes=0-8191', 'Range is still asked for');

  m.server.state.range = true; // the same server honours Range on the next run
  assert.equal((await m.sync()).unchanged, true);
});

test('peekFeedBuild: finds the build early, replays every byte, cancels the source', async () => {
  const text = `<?xml version="1.0"?><rss><channel><title>Bútor – ő</title><lastBuildDate>${BUILD}</lastBuildDate>${'<item><g:id>1</g:id><title>Szék ű</title></item>'.repeat(200)}</channel></rss>`;
  let pulled = 0;
  let cancelled = false;
  const bytes = new TextEncoder().encode(text);
  const source = () =>
    new ReadableStream({
      pull(controller) {
        if (pulled >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(pulled, pulled + 7)); // splits multibyte characters
        pulled += 7;
      },
      cancel() {
        cancelled = true;
      },
    });
  const peek = await peekFeedBuild(source());
  assert.equal(peek.build, BUILD);
  assert.ok(pulled < 200, `stopped after the build (${pulled} bytes)`);
  assert.equal(await new Response(peek.body).text(), text, 'the replayed stream is the whole document');

  pulled = 0;
  const again = await peekFeedBuild(source());
  await again.body.cancel();
  assert.equal(cancelled, true);
  assert.ok(pulled < 200);

  const none = await peekFeedBuild(chunks('<rss><channel><item>no build here</item></channel></rss>', 5), 16);
  assert.equal(none.build, null, 'gives up after maxBytes');
  assert.equal(await new Response(none.body).text(), '<rss><channel><item>no build here</item></channel></rss>');
  const failing = new ReadableStream({ pull() { throw new Error('reset'); } });
  await assert.rejects(peekFeedBuild(failing), /reset/);
});

test('a cut-off feed publishes nothing: no rows, no data_as_of, no build recorded', async () => {
  const m = setup();
  await m.sync();
  const before = m.db.rows("SELECT key, value FROM sync_meta WHERE key IN ('data_as_of', 'feed_build') ORDER BY key");
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', cut: true, items: feedItems().map((x) => x.replace('12900 HUF', '1 HUF')) });
  const cut = await m.sync();
  assert.deepEqual({ ok: cut.ok, error: cut.error }, { ok: false, error: 'feed: the document was cut off before its end; nothing published' });
  assert.deepEqual(m.db.rows("SELECT key, value FROM sync_meta WHERE key IN ('data_as_of', 'feed_build') ORDER BY key"), before);
  assert.equal((await m.call('get_product_details', { id: 301 })).data.price, 12900, 'old data still served');
  assert.equal(Number(m.db.rows("SELECT value FROM sync_meta WHERE key = 'consecutive_failures'")[0].value), 1);
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000' });
  const retry = await m.sync();
  assert.equal(retry.unchanged, undefined, 'the same build is read again (its failed read was not recorded)');
  assert.equal(retry.ok, true);
});

test('invalid items: one is tolerated (its product keeps its previous version), more than 1 % rejects the feed', async () => {
  const m = setup();
  await m.sync();
  const one = feedItems().map((x) => (x.includes('<g:id>301<') ? x.replace('12900 HUF', '12900 EUR') : x));
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: one });
  const r1 = await m.sync();
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.match(r1.warnings.join(' '), /1 invalid feed item\(s\) skipped \(price in EUR, not HUF\)/);
  assert.equal(r1.removed, 0);
  assert.equal((await m.call('get_product_details', { id: 301 })).data.price, 12900, 'previous version kept');
  const two = one.map((x) => (x.includes('<g:id>201<') ? x.replace('39900 HUF', 'x') : x));
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:30:00 +0000', items: two });
  const r2 = await m.sync();
  assert.equal(r2.ok, false);
  assert.match(r2.error, /2 of 7 items are invalid .*nothing published/);
});

test('redirects are not followed and the sync key never leaves the shop origin', async () => {
  const m = setup({ env: { SYNC_KEY: 'k3y' } });
  m.server.state.redirect = 'https://evil.example/feed.xml';
  const r = await m.sync();
  assert.equal(r.ok, false);
  assert.match(r.error, /redirected \(HTTP 301 to https:\/\/evil\.example\/feed\.xml\); redirects are not followed/);
  assert.ok(m.server.state.allRequests.every((x) => x.init.redirect === 'manual'));

  const other = setup({ env: { SYNC_KEY: 'k3y' }, catalog: { feed: { url: 'https://cdn.example.net/feed.xml' } } });
  other.server.state.feedUrls.push('https://cdn.example.net/feed.xml');
  assert.equal((await other.sync()).ok, true);
  const feedCall = other.server.state.allRequests.find((x) => x.url.startsWith('https://cdn.example.net'));
  assert.equal(feedCall.init.headers['X-MCP-Edge-Sync'], undefined, 'another host never gets the key');
  assert.equal(other.server.state.allRequests.find((x) => x.url.includes('/products/categories')).init.headers['X-MCP-Edge-Sync'], 'k3y', 'the shop itself does');
});

test('a sale that ends forces a re-read at that moment', async () => {
  const items = feedItems().map((x) => x.replace('<g:sale_price>44900 HUF</g:sale_price>', '<g:sale_price>44900 HUF</g:sale_price>\n      <g:sale_price_effective_date>2026-12-01T00:00Z/2026-12-13T18:00Z</g:sale_price_effective_date>'));
  const m = setup({ xml: feedXml({ items }) });
  await m.sync();
  assert.equal((await m.call('get_product_details', { id: 101 })).data.price, 44900);
  m.clock.now = Date.parse('2026-12-13T17:00:00Z');
  assert.equal((await m.sync()).unchanged, true);
  m.clock.now = Date.parse('2026-12-13T18:00:00Z');
  const after = await m.sync();
  assert.equal(after.unchanged, undefined, 'same build, but the sale ended');
  assert.equal((await m.call('get_product_details', { id: 101 })).data.price, 49900);
});

test('a busy store: the feed is still synced, with the previous category tree if there is one', async () => {
  const failing = setup({ categoriesStatus: 503 });
  const first = await failing.sync();
  assert.equal(first.ok, true);
  assert.match(first.warnings.join(' '), /category tree not refreshed/);
  assert.deepEqual((await failing.call('get_product_details', { id: 500 })).data.categories, []);

  const m = setup();
  await m.sync();
  m.server.state.categoriesStatus = 503;
  m.server.state.xml = feedXml({ build: 'Sun, 13 Dec 2026 11:00:00 +0000', items: feedItems().map((x) => x.replace('12900 HUF', '11900 HUF')) });
  const later = await m.sync();
  assert.equal(later.categories_changed, false);
  const lamp = (await m.call('get_product_details', { id: 301 })).data;
  assert.equal(lamp.price, 11900);
  assert.deepEqual(lamp.categories, [{ id: 5, name: 'Szerelvények – Lámpák', slug: 'szerelvenyek-lampak' }]);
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
  const doc = await (await m.http('/.well-known/mcp.json')).json();
  assert.match(doc.description, /\(a copy of the store's product feed\)/);
  assert.doesNotMatch(JSON.stringify(doc), /live/i);
  assert.match(doc.tools.find((t) => t.name === 'get_product_details').description, /including its variants with their own prices, stock status and attributes/);
  const list = await (await m.http('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  const search = list.result.tools.find((t) => t.name === 'search_products');
  assert.deepEqual(search.inputSchema.properties.orderby.enum, ['date', 'price', 'title']);
  assert.ok(search.inputSchema.properties.color && !search.inputSchema.properties.match, 'colour filter; no meaning search without semantic config');
  assert.equal(normalizeConfig(feedConfig()).catalog.feedUrl, FEED_URL);
});
