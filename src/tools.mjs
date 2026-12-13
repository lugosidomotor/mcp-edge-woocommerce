/**
 * The read-only MCP tools. Each tool makes at most one upstream Store API request.
 *
 * A tool either returns data or throws:
 *  - ToolError     – the request cannot be answered as asked (bad input, not found); never retryable
 *  - UpstreamError – the store failed; `retryable` tells whether trying again can help
 * The MCP layer turns both into `isError: true` results.
 */
import { UpstreamError } from './store-api.mjs';

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

export const SEARCH_PER_PAGE_MAX = 20;
export const SEARCH_PER_PAGE_DEFAULT = 10;
export const SEARCH_PAGE_MAX = 250;
export const CATEGORIES_PER_PAGE_MAX = 50;
export const CATEGORIES_PER_PAGE_DEFAULT = 25;
const ORDERBY = ['date', 'price', 'popularity', 'title'];

const SUMMARY_FIELDS = ['id', 'name', 'slug', 'sku', 'permalink', 'prices', 'on_sale', 'is_in_stock', 'is_purchasable', 'short_description', 'categories', 'images.0.src'];
const DETAIL_FIELDS = [...SUMMARY_FIELDS, 'description', 'attributes', 'images.1.src', 'images.2.src', 'images.3.src', 'images.4.src'];
const CATEGORY_FIELDS = ['id', 'name', 'slug', 'parent', 'count', 'permalink'];

export function stripHtml(html) {
  if (!html) {
    return '';
  }
  return String(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#8217;|&#039;|&apos;/gi, "'")
    .replace(/&#8211;/gi, '–')
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeSlug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\-_]/g, '')
    .slice(0, 120);
}

export function parsePrices(prices, fallbackCurrency) {
  if (!prices) {
    return { price: null, regular_price: null, sale_price: null, currency: fallbackCurrency };
  }
  const decimals = Number(prices.currency_minor_unit || 0);
  const convert = (v) => (v !== undefined && v !== null && v !== '' ? Number((Number(v) / 10 ** decimals).toFixed(decimals)) : null);
  const out = {
    price: convert(prices.price),
    regular_price: convert(prices.regular_price),
    sale_price: convert(prices.sale_price),
    currency: prices.currency_code || fallbackCurrency,
  };
  if (prices.price_range) {
    out.price_range = { min: convert(prices.price_range.min_amount), max: convert(prices.price_range.max_amount) };
  }
  return out;
}

/**
 * A product can be bought online when WooCommerce says so and it has a price above zero.
 * Catalogue-only items (no price, "Read more" button) are not purchasable.
 */
export function isPurchasable(product, prices) {
  if (product.is_purchasable === false) {
    return false;
  }
  return prices.price > 0 || (prices.price_range ? prices.price_range.max > 0 : false);
}

function formatSummary(p, cfg) {
  const prices = parsePrices(p.prices, cfg.currency.code);
  return {
    id: p.id,
    name: stripHtml(p.name),
    slug: p.slug,
    sku: p.sku || null,
    url: p.permalink,
    ...prices,
    on_sale: Boolean(p.on_sale),
    in_stock: Boolean(p.is_in_stock),
    purchasable: isPurchasable(p, prices),
    short_description: stripHtml(p.short_description).slice(0, 320),
    categories: (p.categories || []).map((c) => ({ id: c.id, name: stripHtml(c.name), slug: c.slug })),
    image: p.images?.[0]?.src ?? null,
  };
}

function formatFull(p, cfg) {
  return {
    ...formatSummary(p, cfg),
    description: stripHtml(p.description).slice(0, 2400),
    attributes: (p.attributes || []).map((a) => ({ name: a.name, terms: (a.terms || []).map((t) => t.name) })),
    images: (p.images || []).slice(0, 5).map((img) => img.src),
  };
}

const quoted = (list) => list.map((v) => `'${v}'`).join(', ');

/**
 * Builds the tool list for a normalized config. `api` is the Store API client.
 */
export function buildTools(cfg, api) {
  const { brand } = cfg;
  const ex = cfg.examples;
  const money = cfg.currency.code;
  const toMinorUnits = (amount) => Math.round(amount * 10 ** cfg.currency.minorUnit);
  const describe = (name, fallback) => cfg.tools[name]?.description ?? fallback;
  const tools = [];

  tools.push({
    name: 'search_products',
    description: describe(
      'search_products',
      `Search the live ${brand} catalog (WooCommerce Store API). Returns product ID, name, price in ${money}, sale price, stock status, purchasability, short description, categories, image and URL.` +
        (cfg.catalog.hideUnpurchasable ? ' Products that cannot be bought online (no price, catalogue-only) are left out.' : ''),
    ),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 100,
          description: `Search keyword${ex.queryLanguage ? ` in ${ex.queryLanguage}` : ''} or model name${ex.searchQueries ? ` (e.g. ${quoted(ex.searchQueries)})` : ''}.`,
        },
        category: {
          type: 'string',
          maxLength: 120,
          description: `Optional WooCommerce category ID (number) or exact slug${ex.categorySlugs ? ` (e.g. ${quoted(ex.categorySlugs)})` : ''}.`,
        },
        min_price: { type: 'number', minimum: 0, description: `Optional minimum price in ${money}.` },
        max_price: { type: 'number', minimum: 0, description: `Optional maximum price in ${money}.` },
        in_stock_only: { type: 'boolean', description: 'If true, only return in-stock products (default: false).' },
        orderby: { type: 'string', enum: ORDERBY, description: 'Sort field (default: popularity).' },
        order: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction (default: desc for popularity/date, asc for price/title).' },
        per_page: { type: 'integer', minimum: 1, maximum: SEARCH_PER_PAGE_MAX, description: `Number of products to return (1–${SEARCH_PER_PAGE_MAX}, default: ${SEARCH_PER_PAGE_DEFAULT}).` },
        page: { type: 'integer', minimum: 1, maximum: SEARCH_PAGE_MAX, description: 'Page number (default: 1).' },
      },
      additionalProperties: false,
    },
    async run(a, ctx) {
      if (a.min_price !== undefined && a.max_price !== undefined && a.min_price > a.max_price) {
        throw new ToolError(`min_price (${a.min_price}) must not be greater than max_price (${a.max_price}).`);
      }
      const perPage = a.per_page ?? SEARCH_PER_PAGE_DEFAULT;
      const page = a.page ?? 1;
      const params = new URLSearchParams({ per_page: String(perPage), page: String(page) });
      if (a.query) {
        params.set('search', a.query);
      }
      if (a.category) {
        const category = /^\d+$/.test(a.category) ? a.category : sanitizeSlug(a.category);
        if (!category) {
          throw new ToolError(`category "${a.category}" is not a category ID or slug.`);
        }
        params.set('category', category);
      }
      // The Store API takes prices in the currency's smallest unit. Asking for at least 1 unit leaves out
      // zero-price (catalogue-only) products upstream, so totals and pagination stay correct.
      const minUnits = a.min_price !== undefined ? toMinorUnits(a.min_price) : 0;
      const floor = cfg.catalog.hideUnpurchasable ? Math.max(1, minUnits) : minUnits;
      if (floor > 0) {
        params.set('min_price', String(floor));
      }
      if (a.max_price !== undefined) {
        params.set('max_price', String(toMinorUnits(a.max_price)));
      }
      if (a.in_stock_only) {
        params.set('stock_status', 'instock');
      }
      const orderby = a.orderby ?? 'popularity';
      params.set('orderby', orderby);
      params.set('order', a.order ?? (orderby === 'price' || orderby === 'title' ? 'asc' : 'desc'));
      params.set('_fields', SUMMARY_FIELDS.join(','));

      const { data, total, totalPages } = await api.get(`/products?${params}`, 60, ctx);
      let products = (Array.isArray(data) ? data : []).map((p) => formatSummary(p, cfg));
      const before = products.length;
      if (cfg.catalog.hideUnpurchasable) {
        products = products.filter((p) => p.purchasable);
      }
      const result = { total_matches: total, page, per_page: perPage, total_pages: totalPages, returned: products.length, products };
      if (before !== products.length) {
        result.excluded_unpurchasable = before - products.length;
      }
      if (totalPages !== null && page > totalPages) {
        result.note = totalPages === 0 ? 'No products match these filters.' : `Page ${page} is past the last page (${totalPages}).`;
      }
      return result;
    },
  });

  tools.push({
    name: 'get_product_details',
    description: describe('get_product_details', `Fetch full live details of a single ${brand} product by numeric WooCommerce product ID or URL slug. Give either id or slug (id wins if both are given).`),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1, description: `Numeric WooCommerce product ID${ex.productId ? ` (e.g. ${ex.productId})` : ''}.` },
        slug: { type: 'string', maxLength: 200, description: `Product URL slug${ex.productSlug ? ` (e.g. '${ex.productSlug}')` : ''}.` },
      },
      additionalProperties: false,
    },
    async run(a, ctx) {
      const fields = `_fields=${DETAIL_FIELDS.join(',')}`;
      if (a.id !== undefined) {
        try {
          const { data } = await api.get(`/products/${a.id}?${fields}`, 60, ctx);
          return formatFull(data, cfg);
        } catch (error) {
          if (error instanceof UpstreamError && error.status === 404) {
            throw new ToolError(`No product found with id ${a.id}.`);
          }
          throw error;
        }
      }
      if (a.slug) {
        const slug = sanitizeSlug(a.slug);
        if (!slug) {
          throw new ToolError(`"${a.slug}" is not a valid product slug.`);
        }
        const { data } = await api.get(`/products?slug=${encodeURIComponent(slug)}&per_page=1&${fields}`, 60, ctx);
        if (!Array.isArray(data) || !data.length) {
          throw new ToolError(`No product found with slug "${slug}".`);
        }
        return formatFull(data[0], cfg);
      }
      throw new ToolError("Provide either a numeric 'id' or a product 'slug'.");
    },
  });

  tools.push({
    name: 'list_categories',
    description: describe('list_categories', `List active ${brand} ${cfg.catalog.description} categories with live product counts and URLs.`),
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', maxLength: 80, description: `Optional category name filter${ex.categorySearch ? ` (e.g. ${quoted(ex.categorySearch)})` : ''}.` },
        parent: { type: 'integer', minimum: 0, description: 'Optional parent category ID (0 = top level).' },
        per_page: { type: 'integer', minimum: 1, maximum: CATEGORIES_PER_PAGE_MAX, description: `Max categories to return (1–${CATEGORIES_PER_PAGE_MAX}, default: ${CATEGORIES_PER_PAGE_DEFAULT}).` },
      },
      additionalProperties: false,
    },
    async run(a, ctx) {
      const params = new URLSearchParams({ per_page: String(a.per_page ?? CATEGORIES_PER_PAGE_DEFAULT), hide_empty: 'true' });
      if (a.search) {
        params.set('search', a.search);
      }
      if (a.parent !== undefined) {
        params.set('parent', String(a.parent));
      }
      params.set('_fields', CATEGORY_FIELDS.join(','));
      const { data } = await api.get(`/products/categories?${params}`, 600, ctx);
      const hidden = new Set(cfg.catalog.excludeCategoryIds);
      const categories = (Array.isArray(data) ? data : [])
        .filter((c) => c.count > 0 && !hidden.has(c.id))
        .map((c) => ({ id: c.id, name: stripHtml(c.name), slug: c.slug, parent: c.parent, count: c.count, url: c.permalink || `${cfg.siteUrl}/product-category/${c.slug}/` }))
        .sort((x, y) => y.count - x.count);
      return { count: categories.length, categories };
    },
  });

  if (cfg.storeInfo) {
    const always = Object.hasOwn(cfg.storeInfo, cfg.storeInfoAlwaysInclude) ? cfg.storeInfoAlwaysInclude : null;
    const topics = Object.keys(cfg.storeInfo).filter((k) => k !== always);
    tools.push({
      name: 'get_store_info',
      description: describe('get_store_info', `Get verified ${brand} store information${topics.length ? ` (${topics.join(', ')})` : ''}.`),
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', enum: ['all', ...topics], description: 'Information topic (default: all).' },
        },
        additionalProperties: false,
      },
      async run(a) {
        const topic = a.topic ?? 'all';
        if (topic === 'all') {
          return cfg.storeInfo;
        }
        return always ? { [always]: cfg.storeInfo[always], [topic]: cfg.storeInfo[topic] } : { [topic]: cfg.storeInfo[topic] };
      },
    });
  }

  return tools;
}
