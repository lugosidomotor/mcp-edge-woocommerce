/**
 * Product feed source for the catalog mirror: Google Merchant Center and Meta catalog feeds (RSS 2.0 or Atom
 * with the Google namespace), as WooCommerce feed plugins publish them as static files.
 *
 * - Change check: the first 8 KB (one HTTP Range request) carry <lastBuildDate> (RSS) or <updated> (Atom);
 *   an ETag / Last-Modified from the previous download is sent as well. Same build → nothing else is
 *   downloaded. A feed without a build date, or a server without Range support, is downloaded in full.
 * - Streaming parse: items are handled as the body arrives (no document-sized string). XML comments are
 *   ignored, a "</item>" inside CDATA does not end an item, and the Google namespace may use any prefix.
 *   An item that is not closed before the next one starts rejects the feed (the two would merge). This is
 *   a parser for product feeds, not a general XML parser: a feed it cannot read item by item is rejected,
 *   never half-read.
 * - Offers are grouped into products by g:item_group_id (the parent product ID), and every offer is also kept
 *   as a variant row, so filters (colour, size, price, stock) are checked on one and the same variant.
 * - Prices must be in the store currency; an item with another currency, a sale price in a different
 *   currency, or an unreadable amount is invalid. A sale counts only inside g:sale_price_effective_date.
 * - Unknown availability is "unknown", never "in stock".
 * - Categories: the feed only names the primary category path (g:product_type). The category tree (IDs,
 *   slugs, URLs) comes from one light Store API request, and each product is matched by its path, then by
 *   the category slugs in its URL, then by a unique category name.
 */
import { fold } from './mirror.mjs';
import { stripHtml } from './tools.mjs';

export const HEAD_BYTES = 8192;
export const FEED_MAX_CHARS = 128 * 1024 * 1024;
// The compact offers stay in memory until their products are built (about 5 KB each); products are built and
// staged one at a time. Measured: 7,722 offers sync with the V8 heap capped at 96 MB, 10,000 do not. The
// limit leaves headroom inside a Worker's 128 MB.
export const FEED_MAX_OFFERS = 6_000;
const MAX_VARIANTS_IN_DETAIL = 50;
const MAX_IMAGES = 5;
const GOOGLE_NS = 'http://base.google.com/ns/1.0';

export class FeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeedError';
  }
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** XML / HTML entities (named basics, decimal, hex) and CDATA sections. */
export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, ref) => {
      if (ref[0] === '#') {
        const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      return NAMED[ref.toLowerCase()] ?? match;
    });
}

/** The build time a feed announces before its first item: RSS <lastBuildDate> / <pubDate>, Atom <updated>. */
export function feedBuild(head) {
  const m = /<(lastBuildDate|pubDate|updated)>([^<]{4,64})<\/\1>/i.exec(String(head ?? ''));
  return m ? m[2].trim() : null;
}

/**
 * Reads the start of a whole-feed answer until its build time shows (at most about `maxBytes`). Returns the
 * build and a stream that replays what was read, then the rest: a changed feed is still parsed from this one
 * download, an unchanged one is cancelled after a few KB. A read error cancels the answer and propagates.
 */
export async function peekFeedBuild(stream, maxBytes = HEAD_BYTES) {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks = [];
  let text = '';
  let bytes = 0;
  let build = null;
  let ended = false;
  try {
    while (!build && bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      build = feedBuild(text);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const body = new ReadableStream({
    async pull(controller) {
      if (chunks.length) {
        controller.enqueue(chunks.shift());
        return;
      }
      const { done, value } = ended ? { done: true } : await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      chunks.length = 0;
      return ended ? undefined : reader.cancel(reason);
    },
  });
  return { build, body };
}

/** The prefix the document binds to the Google namespace ("g" by convention). */
export function googlePrefix(head) {
  const m = new RegExp(`xmlns:([A-Za-z_][\\w.-]*)\\s*=\\s*["']${GOOGLE_NS.replace(/[.]/g, '\\.')}/?["']`).exec(String(head ?? ''));
  return m ? m[1] : 'g';
}

/** All fields of one <item> / <entry>: { name: [values] } with the namespace prefix removed and entities decoded. */
export function parseItem(xml, prefix = 'g') {
  const fields = {};
  const add = (name, value) => {
    (fields[name] ??= []).push(value);
  };
  const body = xml.replace(/^<(item|entry)\b[^>]*>/i, '').replace(/<\/(item|entry)>$/i, '');
  const strip = new RegExp(`^(?:${prefix.replace(/[.-]/g, '\\$&')}|g):`, 'i');
  for (const m of body.matchAll(/<((?:[A-Za-z_][\w.-]*:)?[a-z_0-9]+)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const name = m[1].replace(strip, '');
    if (name.includes(':')) {
      continue; // another namespace
    }
    add(name.toLowerCase(), decodeEntities(m[2]).trim());
  }
  if (!fields.link) {
    const href = /<link\b[^>]*\bhref="([^"]+)"/i.exec(body); // Atom
    if (href) {
      add('link', decodeEntities(href[1]));
    }
  }
  return fields;
}

/**
 * Index of the closing tag of an item whose body starts at `from`, skipping CDATA sections; -1 when more
 * data is needed. Every search is bounded by the item, so the cost is linear in the feed size.
 */
function findClose(buffer, from, tag) {
  const close = `</${tag}>`;
  let at = from;
  for (;;) {
    const end = buffer.indexOf(close, at);
    if (end < 0) {
      return -1;
    }
    const cdata = buffer.slice(at, end).indexOf('<![CDATA[');
    if (cdata < 0) {
      return end;
    }
    const cdataEnd = buffer.indexOf(']]>', at + cdata + 9);
    if (cdataEnd < 0) {
      return -1;
    }
    at = cdataEnd + 3;
  }
}

const ITEM_START = /<(item|entry)[\s>]/g;

/**
 * Reads a feed body item by item. Calls onItem(xml, prefix) per <item>/<entry>; returns
 * { head, items, complete, prefix }. `complete`: the document ended with </rss> or </feed> (not cut off).
 * Linear in the feed size whatever the chunk sizes: a read position moves through the buffer, which is
 * compacted only when the next chunk arrives.
 */
export async function readFeed(stream, onItem, { maxChars = FEED_MAX_CHARS, maxItems = FEED_MAX_OFFERS } = {}) {
  if (!stream) {
    throw new FeedError('the feed answer has no body');
  }
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let pos = 0;
  let head = null;
  let prefix = 'g';
  let chars = 0;
  let items = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chars += value.length;
      if (chars > maxChars) {
        throw new FeedError(`the feed is larger than ${Math.round(maxChars / 1048576)} MB`);
      }
      buffer = buffer.slice(pos) + value;
      pos = 0;
      for (;;) {
        ITEM_START.lastIndex = pos;
        const found = ITEM_START.exec(buffer);
        const start = found ? found.index : -1;
        // A comment before the next item (or in the tail): skip it; an unfinished one waits for more data.
        const gap = start >= 0 ? buffer.slice(pos, start).indexOf('<!--') : buffer.indexOf('<!--', pos) - pos;
        const comment = gap >= 0 ? pos + gap : -1;
        if (comment >= 0) {
          const commentEnd = buffer.indexOf('-->', comment + 4);
          if (commentEnd < 0) {
            break;
          }
          if (head === null && start >= 0 && comment < start) {
            head = buffer.slice(0, comment);
            prefix = googlePrefix(head);
          }
          pos = commentEnd + 3;
          continue;
        }
        if (start < 0) {
          break;
        }
        if (head === null) {
          head = buffer.slice(0, start);
          prefix = googlePrefix(head);
        }
        const tag = found[1];
        const end = findClose(buffer, start, tag);
        if (end < 0) {
          pos = start;
          break;
        }
        // Another item starting before this one's end means a missing closing tag: two products would merge.
        ITEM_START.lastIndex = start + 1;
        const next = ITEM_START.exec(buffer);
        if (next && next.index < end) {
          throw new FeedError(`item ${items + 1} is not closed before the next one starts`);
        }
        const close = end + tag.length + 3;
        if (++items > maxItems) {
          throw new FeedError(`the feed has more than ${maxItems} items`);
        }
        onItem(buffer.slice(start, close).replace(/<!--[\s\S]*?-->/g, ''), prefix);
        pos = close;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof FeedError) {
      throw error;
    }
    throw new FeedError('the feed download broke off or timed out');
  }
  const tail = buffer.slice(pos).replace(/<!--[\s\S]*?-->/g, '');
  return { head: head ?? tail, items, prefix, complete: /<\/(rss|feed)>\s*$/i.test(tail) };
}

/** "49900 HUF", "129.90 EUR" (Google format; a decimal comma is tolerated) → { amount, currency }. */
export function parsePrice(text) {
  const m = /^\s*(\d+(?:[.,]\d{1,4})?)\s*([A-Z]{3})\s*$/.exec(String(text ?? ''));
  if (!m) {
    return null;
  }
  const amount = Number(m[1].replace(',', '.'));
  return Number.isFinite(amount) ? { amount, currency: m[2] } : null;
}

/** "2026-12-01T00:00+01:00/2026-12-08T23:59+01:00" → { start, end } in ms (either may be null). */
export function parseSaleWindow(text) {
  const [a, b] = String(text ?? '').split('/');
  if (!a || !b) {
    return null;
  }
  const start = Date.parse(a.trim());
  const end = Date.parse(b.trim());
  return Number.isFinite(start) || Number.isFinite(end) ? { start: Number.isFinite(start) ? start : null, end: Number.isFinite(end) ? end : null } : null;
}

const STOCK = {
  'in stock': 'instock',
  in_stock: 'instock',
  'available for order': 'onbackorder',
  backorder: 'onbackorder',
  preorder: 'onbackorder',
  'pre-order': 'onbackorder',
  pre_order: 'onbackorder',
  'out of stock': 'outofstock',
  out_of_stock: 'outofstock',
  discontinued: 'outofstock',
};

/**
 * The parent's name from its variants' titles ("Matrac – 80x200 cm", "Matrac – 90x200 cm" → "Matrac"): their
 * common beginning, cut at a word boundary, without a trailing separator. A single variant loses a trailing
 * " – <its attribute values>" part.
 */
export function groupName(titles, attributeValues = []) {
  if (titles.length === 1) {
    const title = titles[0];
    const cut = title.lastIndexOf(' – ') >= 0 ? title.lastIndexOf(' – ') : title.lastIndexOf(' - ');
    if (cut > 0) {
      const suffix = fold(title.slice(cut + 3));
      // Feed plugins join several values with "/" in g:color but with ", " in the title.
      const parts = attributeValues.flatMap((v) => String(v ?? '').split(/\s*[/,]\s*/)).filter(Boolean);
      if (parts.some((v) => suffix.includes(fold(v)))) {
        return title.slice(0, cut).trim();
      }
    }
    return title;
  }
  let prefix = titles[0];
  for (const title of titles.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < title.length && prefix[i] === title[i]) {
      i++;
    }
    prefix = prefix.slice(0, i);
  }
  if (titles.some((t) => t.length > prefix.length && !/\s/.test(t[prefix.length]))) {
    prefix = prefix.replace(/\S*$/, '');
  }
  prefix = prefix.replace(/[\s\-–—,:;/|(]+$/u, '').trim();
  return prefix.length >= 3 ? prefix : titles[0];
}

/**
 * Category lookup over the store's category tree (formatted categories: id, name, slug, parent).
 * resolve(productType, link) → category id or null; path(id) → "A > B > C".
 */
export function categoryIndex(categories) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const byPath = new Map();
  const bySlug = new Map();
  const byName = new Map();
  const push = (map, key, id) => map.set(key, [...(map.get(key) ?? []), id]);
  const names = (c) => {
    const out = [];
    const seen = new Set();
    for (let node = c; node && !seen.has(node.id); node = byId.get(node.parent)) {
      seen.add(node.id);
      out.unshift(decodeEntities(node.name));
    }
    return out;
  };
  for (const c of categories) {
    push(byPath, names(c).map(fold).join(' > '), c.id);
    push(bySlug, String(c.slug).toLowerCase(), c.id);
    push(byName, fold(decodeEntities(c.name)), c.id);
  }
  const unique = (list) => (list && list.length === 1 ? list[0] : null);
  return {
    byId,
    path: (id) => (byId.has(id) ? names(byId.get(id)).join(' > ') : ''),
    resolve(productType, link) {
      const parts = String(productType ?? '')
        .split('>')
        .map((p) => fold(p))
        .filter(Boolean);
      const exact = parts.length ? unique(byPath.get(parts.join(' > '))) : null;
      if (exact !== null) {
        return exact;
      }
      let segments = [];
      try {
        segments = new URL(link).pathname.split('/').filter(Boolean).slice(0, -1);
      } catch {
        // no usable link
      }
      for (const segment of segments.reverse()) {
        let slug = segment.toLowerCase();
        try {
          slug = decodeURIComponent(segment).toLowerCase();
        } catch {
          // keep it encoded
        }
        const id = unique(bySlug.get(slug)) ?? unique(bySlug.get(segment.toLowerCase()));
        if (id !== null) {
          return id;
        }
      }
      return parts.length ? unique(byName.get(parts[parts.length - 1])) : null;
    },
  };
}

const first = (fields, name) => fields[name]?.find((v) => v !== '') ?? null;

/**
 * One feed item (parseItem() result) as a compact offer: { offer } or { invalid: reason, group }.
 * `group` is the numeric product ID when it can be read, so the copy can keep that product's previous data.
 */
export function toOffer(fields, cfg, now = Date.now()) {
  const id = first(fields, 'id');
  const groupRaw = first(fields, 'item_group_id') ?? id;
  const group = /^\d+$/.test(String(groupRaw)) ? Number(groupRaw) : null;
  const invalid = (reason) => ({ invalid: reason, group });
  if (!/^\d+$/.test(String(id)) || group === null) {
    return invalid('no numeric id / item_group_id');
  }
  const title = first(fields, 'title');
  if (!title) {
    return invalid('no title');
  }
  const price = parsePrice(first(fields, 'price'));
  if (!price) {
    return invalid('no readable price');
  }
  if (price.currency !== cfg.currency.code) {
    return invalid(`price in ${price.currency}, not ${cfg.currency.code}`);
  }
  const scale = 10 ** cfg.currency.minorUnit;
  const minor = (amount) => Math.round(amount * scale);
  if (!Number.isSafeInteger(minor(price.amount))) {
    return invalid('price out of range');
  }
  let sale = null;
  const saleText = first(fields, 'sale_price');
  if (saleText) {
    sale = parsePrice(saleText);
    if (!sale || sale.currency !== price.currency || !Number.isSafeInteger(minor(sale.amount))) {
      return invalid('unreadable sale price or another currency');
    }
    if (sale.amount >= price.amount) {
      sale = null; // not a reduction
    }
  }
  const window = sale ? parseSaleWindow(first(fields, 'sale_price_effective_date')) : null;
  const saleActive = Boolean(sale && (!window || ((window.start === null || window.start <= now) && (window.end === null || now < window.end))));
  const availability = String(first(fields, 'availability') ?? '').toLowerCase();
  const offer = {
    id: Number(id),
    group,
    isVariant: Boolean(first(fields, 'item_group_id')),
    title: stripHtml(title),
    description: stripHtml(first(fields, 'description') ?? '').slice(0, 2400),
    link: first(fields, 'link'),
    images: [...(fields.image_link ?? []), ...(fields.additional_image_link ?? [])].filter(Boolean).slice(0, 8),
    stock: STOCK[availability] ?? 'unknown',
    regular: price.amount,
    current: saleActive ? sale.amount : price.amount,
    onSale: saleActive,
    // Future moments when this price changes by itself (a sale starts or ends).
    boundaries: sale && window ? [window.start, window.end].filter((t) => t !== null && t > now) : [],
    currency: price.currency,
    codes: [first(fields, 'mpn'), first(fields, 'gtin')].filter(Boolean),
    attributes: Object.fromEntries(['color', 'size', 'material'].map((k) => [k, first(fields, k)]).filter(([, v]) => v)),
    brand: first(fields, 'brand'),
    productType: first(fields, 'product_type'),
    googleCategory: first(fields, 'google_product_category'),
  };
  // V8 keeps substrings as views of their source: every field would hold the whole read buffer (tens of KB)
  // alive. A JSON round trip gives the offer its own small strings, so the buffers can be freed.
  return { offer: JSON.parse(JSON.stringify(offer)) };
}

const STOCK_ORDER = ['instock', 'onbackorder', 'outofstock', 'unknown'];

/** Product stock from its variants: in stock if any is, else on backorder, else out of stock, else unknown. */
export function combineStock(statuses) {
  for (const status of STOCK_ORDER) {
    if (statuses.includes(status)) {
      return status;
    }
  }
  return 'unknown';
}

/** Offers grouped by product ID (feed order) and the next moment a price changes by itself. */
export function groupOffers(offers) {
  const groups = new Map();
  let nextPriceChange = null;
  for (const offer of offers) {
    if (!groups.has(offer.group)) {
      groups.set(offer.group, []);
    }
    groups.get(offer.group).push(offer);
    for (const t of offer.boundaries) {
      nextPriceChange = nextPriceChange === null ? t : Math.min(nextPriceChange, t);
    }
  }
  return { groups, nextPriceChange };
}

/**
 * One product record from its offers (see src/sync.mjs, which builds them one at a time so that only the
 * compact offers and the current product are in memory). categoryIds is empty when no store category matched.
 */
export function buildRecord(id, list, cfg, index) {
  const scale = 10 ** cfg.currency.minorUnit;
  const lead = list[0];
  const variable = list.some((o) => o.isVariant);
  const attributeValues = list.flatMap((o) => Object.values(o.attributes));
  const name = variable ? groupName(list.map((o) => o.title), attributeValues) : lead.title;
  let url = lead.link;
  let slug = '';
  try {
    const u = new URL(lead.link);
    if (variable) {
      u.search = '';
    }
    u.hash = '';
    url = u.href;
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    try {
      slug = decodeURIComponent(last).toLowerCase();
    } catch {
      slug = last.toLowerCase();
    }
  } catch {
    url = null;
  }
  const cheapest = list.reduce((a, b) => (b.current < a.current ? b : a));
  const min = cheapest.current;
  const max = Math.max(...list.map((o) => o.current));
  const stock = combineStock(list.map((o) => o.stock));
  const categoryId = index ? index.resolve(lead.productType, lead.link) : null;
  const category = categoryId !== null ? index.byId.get(categoryId) : null;
  const summary = {
    id,
    name,
    slug,
    sku: !variable && lead.codes.length ? lead.codes[0] : null,
    url,
    price: min,
    regular_price: cheapest.regular,
    sale_price: min,
    currency: lead.currency,
    ...(min !== max ? { price_range: { min, max } } : {}),
    on_sale: list.some((o) => o.onSale),
    // WooCommerce's meaning: can be ordered now (backorders included). stock_status says which.
    in_stock: stock === 'instock' || stock === 'onbackorder',
    stock_status: stock,
    purchasable: max > 0,
    short_description: lead.description.slice(0, 320),
    categories: category ? [{ id: category.id, name: stripHtml(category.name), slug: String(category.slug ?? '') }] : [],
    image: lead.images[0] ?? null,
  };
  const attributeTerms = (key) => [...new Set(list.map((o) => o.attributes[key]).filter(Boolean))];
  const attributes = [
    ['Color', attributeTerms('color')],
    ['Size', attributeTerms('size')],
    ['Material', attributeTerms('material')],
    ['Brand', lead.brand ? [lead.brand] : []],
  ]
    .filter(([, terms]) => terms.length)
    .map(([n, terms]) => ({ name: n, terms }));
  const variants = list.map((o) => ({
    id: o.id,
    title: o.title,
    text: fold([o.title, ...Object.values(o.attributes), ...o.codes].join(' ')),
    color: fold(o.attributes.color ?? ''),
    size: fold(o.attributes.size ?? ''),
    material: fold(o.attributes.material ?? ''),
    priceMin: Math.round(o.current * scale),
    priceMax: Math.round(o.current * scale),
    regularMinor: Math.round(o.regular * scale),
    onSale: o.onSale,
    stockStatus: o.stock,
    sku: o.codes[0] ?? null,
    codes: o.codes,
    url: o.link ?? null,
    image: o.images[0] ?? null,
    attributes: o.attributes,
    price: o.current,
    regular: o.regular,
  }));
  const detail = {
    ...summary,
    description: lead.description.slice(0, 2400),
    attributes,
    images: [...new Set(lead.images)].slice(0, MAX_IMAGES),
    ...(variable
      ? {
          variants: variants.slice(0, MAX_VARIANTS_IN_DETAIL).map((v) => ({
            id: v.id,
            name: v.title,
            url: v.url,
            price: v.price,
            regular_price: v.regular,
            in_stock: v.stockStatus === 'instock' || v.stockStatus === 'onbackorder',
            stock_status: v.stockStatus,
            attributes: v.attributes,
            image: v.image,
          })),
        }
      : {}),
  };
  const codes = [...new Set(list.flatMap((o) => o.codes))];
  const categoryPath = categoryId !== null ? index.path(categoryId) : '';
  return {
    id,
    slug,
    skus: codes,
    offerIds: variable ? list.map((o) => o.id) : [],
    baseText: fold([name, lead.brand ?? ''].join(' ')),
    nameSort: fold(name),
    categoryIds: categoryId !== null ? [categoryId] : [],
    googleCategory: lead.googleCategory,
    priceMin: Math.round(min * scale),
    priceMax: Math.round(max * scale),
    onSale: summary.on_sale,
    stockStatus: stock,
    purchasable: summary.purchasable,
    inCatalog: true,
    inSearch: true,
    popularityRank: null,
    dateRank: null,
    variants,
    embedText: [name, categoryPath, ...attributes.map((a) => `${a.name}: ${a.terms.slice(0, 12).join(', ')}`), lead.description.slice(0, 400)].filter(Boolean).join('\n'),
    summary,
    detail,
  };
}

/** All records at once (tests); the sync uses groupOffers + buildRecord. */
export function buildRecords(offers, cfg, index) {
  const { groups, nextPriceChange } = groupOffers(offers);
  const records = [];
  let unmatchedCategories = 0;
  for (const [id, list] of groups) {
    const record = buildRecord(id, list, cfg, index);
    if (!record.categoryIds.length) {
      unmatchedCategories++;
    }
    records.push(record);
  }
  return { records, unmatchedCategories, nextPriceChange };
}
