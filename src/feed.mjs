/**
 * Product feed source for the catalog mirror: Google Merchant Center and Meta catalog feeds (RSS 2.0 or Atom
 * with the g: namespace), as WooCommerce feed plugins publish them as static files.
 *
 * - Change check: the first 8 KB (one HTTP Range request) carry <lastBuildDate> (RSS) or <updated> (Atom).
 *   When it equals the last processed build, nothing else is downloaded. A feed without a build date, or a
 *   server without Range support, is downloaded and compared by content hash.
 * - Streaming parse: items are handled as the body arrives, so memory does not grow with the feed size.
 * - Offers are grouped into products by g:item_group_id (the parent product ID; variations carry it), so a
 *   chair in six colours is one product with six variants, like on the storefront.
 * - IDs must be the WooCommerce product / variation IDs (numbers), as most WooCommerce feed plugins emit them.
 * - Categories: the feed only names the primary category path (g:product_type). The category tree (IDs,
 *   slugs, URLs) comes from one light Store API request (no products are rendered), and each product is
 *   matched by its path, then by the category slugs in its URL, then by a unique category name.
 */
import { fold } from './mirror.mjs';
import { stripHtml } from './tools.mjs';

export const HEAD_BYTES = 8192;
export const FEED_MAX_CHARS = 128 * 1024 * 1024;
export const FEED_MAX_OFFERS = 200_000;
const MAX_VARIANTS = 50;
const MAX_IMAGES = 5;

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

/** All fields of one <item> / <entry>: { name: [values] } with the g: prefix removed and entities decoded. */
export function parseItem(xml) {
  const fields = {};
  const add = (name, value) => {
    (fields[name] ??= []).push(value);
  };
  const body = xml.replace(/^<(item|entry)\b[^>]*>/i, '').replace(/<\/(item|entry)>$/i, '');
  for (const m of body.matchAll(/<((?:g:)?[a-z_0-9]+)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    add(m[1].replace(/^g:/i, '').toLowerCase(), decodeEntities(m[2]).trim());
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
 * Reads a feed body item by item. Calls onItem(xml) per <item>/<entry>; returns { head, items, complete }.
 * `complete`: the document ended with </rss> or </feed> (not cut off).
 */
export async function readFeed(stream, onItem, { maxChars = FEED_MAX_CHARS, maxItems = FEED_MAX_OFFERS } = {}) {
  if (!stream) {
    throw new FeedError('the feed answer has no body');
  }
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let head = null;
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
      buffer += value;
      for (;;) {
        const start = buffer.search(/<(item|entry)[\s>]/);
        if (start < 0) {
          break;
        }
        if (head === null) {
          head = buffer.slice(0, start);
        }
        const tag = buffer.startsWith('<item', start) ? 'item' : 'entry';
        const end = buffer.indexOf(`</${tag}>`, start);
        if (end < 0) {
          buffer = buffer.slice(start);
          break;
        }
        const close = end + tag.length + 3;
        if (++items > maxItems) {
          throw new FeedError(`the feed has more than ${maxItems} items`);
        }
        onItem(buffer.slice(start, close));
        buffer = buffer.slice(close);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof FeedError) {
      throw error;
    }
    throw new FeedError('the feed download broke off or timed out');
  }
  return { head: head ?? buffer, items, complete: /<\/(rss|feed)>\s*$/i.test(buffer) };
}

/** "49900 HUF", "129.90 EUR" (Google format; a decimal comma is tolerated) → { amount, currency }. */
export function parsePrice(text) {
  const m = /^\s*(\d+(?:[.,]\d{1,4})?)\s*([A-Z]{3})\s*$/.exec(String(text ?? ''));
  return m ? { amount: Number(m[1].replace(',', '.')), currency: m[2] } : null;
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
 * resolve(productType, link) → category id or null.
 */
export function categoryIndex(categories) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const byPath = new Map();
  const bySlug = new Map();
  const byName = new Map();
  const push = (map, key, id) => map.set(key, [...(map.get(key) ?? []), id]);
  for (const c of categories) {
    const names = [];
    const seen = new Set();
    for (let node = c; node && !seen.has(node.id); node = byId.get(node.parent)) {
      seen.add(node.id);
      names.unshift(fold(decodeEntities(node.name)));
    }
    push(byPath, names.join(' > '), c.id);
    push(bySlug, String(c.slug).toLowerCase(), c.id);
    push(byName, fold(decodeEntities(c.name)), c.id);
  }
  const unique = (list) => (list && list.length === 1 ? list[0] : null);
  return {
    byId,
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
 * One feed item (parseItem() result) as a compact offer, or null when it has no numeric id / item_group_id,
 * no title or no price. Only what the copy keeps survives, so memory stays small while the feed streams in.
 */
export function toOffer(fields) {
  const id = first(fields, 'id');
  const group = first(fields, 'item_group_id') ?? id;
  const price = parsePrice(first(fields, 'price'));
  const title = first(fields, 'title');
  if (!/^\d+$/.test(String(id)) || !/^\d+$/.test(String(group)) || !price || !title) {
    return null;
  }
  const sale = parsePrice(first(fields, 'sale_price'));
  const onSale = Boolean(sale && sale.amount < price.amount);
  return {
    id: Number(id),
    group: Number(group),
    isVariant: Boolean(first(fields, 'item_group_id')),
    title: stripHtml(title),
    description: stripHtml(first(fields, 'description') ?? '').slice(0, 2400),
    link: first(fields, 'link'),
    images: [...(fields.image_link ?? []), ...(fields.additional_image_link ?? [])].filter(Boolean).slice(0, 8),
    stock: STOCK[String(first(fields, 'availability') ?? '').toLowerCase()] ?? 'instock',
    regular: price.amount,
    current: onSale ? sale.amount : price.amount,
    currency: price.currency,
    onSale,
    codes: [first(fields, 'mpn'), first(fields, 'gtin')].filter(Boolean),
    attributes: Object.fromEntries(['color', 'size', 'material'].map((k) => [k, first(fields, k)]).filter(([, v]) => v)),
    brand: first(fields, 'brand'),
    productType: first(fields, 'product_type'),
  };
}

/**
 * Groups offers (toOffer() results) into product records for the mirror (see src/sync.mjs).
 * @returns {{ records: object[], unmatchedCategories: number }}
 */
export function buildRecords(offers, cfg, index) {
  const scale = 10 ** cfg.currency.minorUnit;
  const groups = new Map();
  for (const offer of offers) {
    const key = offer.group;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(offer);
  }

  const records = [];
  let unmatchedCategories = 0;
  for (const [id, list] of groups) {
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
    const stock = list.some((o) => o.stock === 'instock') ? 'instock' : list.some((o) => o.stock === 'onbackorder') ? 'onbackorder' : 'outofstock';
    const categoryId = index ? index.resolve(lead.productType, lead.link) : null;
    if (categoryId === null) {
      unmatchedCategories++;
    }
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
      in_stock: stock !== 'outofstock',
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
    const detail = {
      ...summary,
      description: lead.description.slice(0, 2400),
      attributes,
      images: [...new Set(lead.images)].slice(0, MAX_IMAGES),
      ...(variable
        ? {
            variants: list.slice(0, MAX_VARIANTS).map((o) => ({
              id: o.id,
              name: o.title,
              url: o.link ?? null,
              price: o.current,
              regular_price: o.regular,
              in_stock: o.stock !== 'outofstock',
              attributes: o.attributes,
              image: o.images[0] ?? null,
            })),
          }
        : {}),
    };
    const codes = [...new Set(list.flatMap((o) => o.codes))];
    records.push({
      id,
      slug,
      skus: codes,
      offerIds: variable ? list.map((o) => o.id) : [],
      searchText: fold([name, ...new Set(list.map((o) => o.title)), ...codes, ...attributeValues].join(' ')),
      nameSort: fold(name),
      categoryIds: categoryId !== null ? [categoryId] : [],
      priceMin: Math.round(min * scale),
      priceMax: Math.round(max * scale),
      onSale: summary.on_sale,
      stockStatus: stock,
      purchasable: summary.purchasable,
      inCatalog: true,
      inSearch: true,
      popularityRank: null,
      dateRank: null,
      summary,
      detail,
    });
  }
  return { records, unmatchedCategories };
}
