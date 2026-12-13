/**
 * The read-only MCP tools. Each tool makes at most one upstream Store API request, or, with the catalog
 * mirror enabled (catalog.mirror), reads only the D1 copy of the catalog and never contacts the store.
 *
 * A tool either returns data or throws:
 *  - ToolError     – the request cannot be answered as asked (bad input, not found); never retryable
 *  - UpstreamError – the store failed; `retryable` tells whether trying again can help
 * The MCP layer turns both into `isError: true` results.
 */
import { searchTerms } from './mirror.mjs';
import { unexpected, UpstreamError } from './store-api.mjs';

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

export const SEARCH_PER_PAGE_MAX = 10;
export const SEARCH_PER_PAGE_DEFAULT = 10;
export const SEARCH_PAGE_MAX = 250;
export const CATEGORIES_PER_PAGE_MAX = 50;
export const CATEGORIES_PER_PAGE_DEFAULT = 25;
export const PRICE_MAX = 1_000_000_000;
export const BATCH_MAX = 20;
const BATCH_VARIANTS = 10;
const BATCH_DESCRIPTION = 600;

export const SUMMARY_FIELDS = ['id', 'name', 'slug', 'sku', 'permalink', 'prices', 'on_sale', 'is_in_stock', 'is_on_backorder', 'is_purchasable', 'short_description', 'categories', 'images.0.src'];
export const DETAIL_FIELDS = [...SUMMARY_FIELDS, 'description', 'attributes', 'images.1.src', 'images.2.src', 'images.3.src', 'images.4.src'];
export const CATEGORY_FIELDS = ['id', 'name', 'slug', 'parent', 'count', 'permalink'];

/** Every tool only reads public catalog data. */
export const READ_ONLY = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

// ---------------------------------------------------------------------------------------------------------
// Upstream response validation: a malformed answer must not look like "no products".
// ---------------------------------------------------------------------------------------------------------
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isProduct = (p) => isRecord(p) && Number.isInteger(p.id);
export const expectProductList = (d) => (!Array.isArray(d) ? 'expected a list of products' : d.every(isProduct) ? null : 'a product without a numeric id');
export const expectProduct = (d) => (isProduct(d) ? null : 'expected a product object');
export const expectCategoryList = (d) => (!Array.isArray(d) ? 'expected a list of categories' : d.every(isProduct) ? null : 'a category without a numeric id');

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
  if (prices === undefined || prices === null) {
    return { price: null, regular_price: null, sale_price: null, currency: fallbackCurrency };
  }
  if (!isRecord(prices)) {
    throw new Error('prices is not an object');
  }
  const decimals = prices.currency_minor_unit === undefined ? 0 : prices.currency_minor_unit;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 4) {
    throw new Error(`currency_minor_unit ${JSON.stringify(prices.currency_minor_unit)} is not 0–4`);
  }
  if (prices.currency_code !== undefined && !/^[A-Z]{3}$/.test(String(prices.currency_code))) {
    throw new Error(`currency_code ${JSON.stringify(prices.currency_code)} is not an ISO 4217 code`);
  }
  const convert = (v) => {
    if (v === undefined || v === null || v === '') {
      return null;
    }
    const n = typeof v === 'number' ? v : /^-?\d+$/.test(String(v)) ? Number(v) : NaN;
    if (!Number.isSafeInteger(n)) {
      throw new Error(`price amount ${JSON.stringify(v)} is not an integer in minor units`);
    }
    return Number((n / 10 ** decimals).toFixed(decimals));
  };
  const out = {
    price: convert(prices.price),
    regular_price: convert(prices.regular_price),
    sale_price: convert(prices.sale_price),
    currency: prices.currency_code || fallbackCurrency,
  };
  if (isRecord(prices.price_range)) {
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

export function formatSummary(p, cfg) {
  if (typeof p.name !== 'string') {
    throw new Error(`product ${p.id} has no name`);
  }
  const prices = parsePrices(p.prices, cfg.currency.code);
  return {
    id: p.id,
    name: stripHtml(p.name),
    slug: typeof p.slug === 'string' ? p.slug : '',
    sku: p.sku || null,
    url: typeof p.permalink === 'string' ? p.permalink : null,
    ...prices,
    on_sale: Boolean(p.on_sale),
    in_stock: Boolean(p.is_in_stock),
    stock_status: p.is_on_backorder ? 'onbackorder' : p.is_in_stock ? 'instock' : 'outofstock',
    purchasable: isPurchasable(p, prices),
    short_description: stripHtml(p.short_description).slice(0, 320),
    categories: (Array.isArray(p.categories) ? p.categories : []).filter(isProduct).map((c) => ({ id: c.id, name: stripHtml(c.name), slug: String(c.slug ?? '') })),
    image: typeof p.images?.[0]?.src === 'string' ? p.images[0].src : null,
  };
}

export function formatFull(p, cfg) {
  return {
    ...formatSummary(p, cfg),
    description: stripHtml(p.description).slice(0, 2400),
    attributes: (Array.isArray(p.attributes) ? p.attributes : []).map((a) => ({ name: String(a?.name ?? ''), terms: (Array.isArray(a?.terms) ? a.terms : []).map((t) => String(t?.name ?? '')) })),
    images: (Array.isArray(p.images) ? p.images : []).slice(0, 5).map((img) => img?.src).filter((src) => typeof src === 'string'),
  };
}

export function formatCategory(c, cfg) {
  return {
    id: c.id,
    name: stripHtml(c.name),
    slug: String(c.slug ?? ''),
    parent: Number.isInteger(c.parent) ? c.parent : 0,
    count: Number.isInteger(c.count) ? c.count : 0,
    url: typeof c.permalink === 'string' && c.permalink ? c.permalink : `${cfg.siteUrl}/product-category/${c.slug}/`,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Output schemas (structuredContent, MCP 2025-06-18+). Nullable fields are declared as such.
// ---------------------------------------------------------------------------------------------------------
const NUM_OR_NULL = { type: ['number', 'null'] };
const INT_OR_NULL = { type: ['integer', 'null'] };
const PRODUCT_PROPERTIES = {
  id: { type: 'integer' },
  name: { type: 'string' },
  slug: { type: 'string' },
  sku: { type: ['string', 'null'] },
  url: { type: ['string', 'null'] },
  price: NUM_OR_NULL,
  regular_price: NUM_OR_NULL,
  sale_price: NUM_OR_NULL,
  currency: { type: 'string' },
  price_range: { type: 'object', properties: { min: NUM_OR_NULL, max: NUM_OR_NULL } },
  on_sale: { type: 'boolean' },
  in_stock: { type: 'boolean', description: 'Can be ordered now (WooCommerce meaning: backorders included). stock_status says which.' },
  stock_status: { type: 'string', enum: ['instock', 'onbackorder', 'outofstock', 'unknown'] },
  purchasable: { type: 'boolean', description: 'Can be bought online (has a price, WooCommerce allows purchase).' },
  short_description: { type: 'string' },
  categories: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, slug: { type: 'string' } }, required: ['id', 'name', 'slug'] } },
  image: { type: ['string', 'null'] },
};
const DATA_AS_OF = {
  type: 'string',
  description: 'Catalog mirror only: when this copy of the catalog was last synchronized with the store (ISO 8601). Prices and stock may have changed since.',
};
const PRODUCT_REQUIRED = ['id', 'name', 'slug', 'sku', 'url', 'price', 'regular_price', 'sale_price', 'currency', 'on_sale', 'in_stock', 'stock_status', 'purchasable', 'short_description', 'categories', 'image'];

const SEARCH_OUTPUT = {
  type: 'object',
  properties: {
    total_matches: { ...INT_OR_NULL, description: 'Matches counted by the store. Counted before the purchasable safety filter, so it can exceed what the pages return.' },
    page: { type: 'integer' },
    per_page: { type: 'integer' },
    total_pages: { ...INT_OR_NULL, description: 'Pages counted by the store (same caveat as total_matches).' },
    returned: { type: 'integer' },
    excluded_unpurchasable: { type: 'integer', description: 'Products on this page dropped because they cannot be bought online.' },
    note: { type: 'string' },
    data_as_of: DATA_AS_OF,
    products: { type: 'array', items: { type: 'object', properties: PRODUCT_PROPERTIES, required: PRODUCT_REQUIRED } },
  },
  required: ['total_matches', 'page', 'per_page', 'total_pages', 'returned', 'products'],
};
const DETAIL_OUTPUT = {
  type: 'object',
  properties: {
    ...PRODUCT_PROPERTIES,
    description: { type: 'string' },
    attributes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, terms: { type: 'array', items: { type: 'string' } } }, required: ['name', 'terms'] } },
    images: { type: 'array', items: { type: 'string' } },
    variants: {
      type: 'array',
      description: 'Feed copy only: the purchasable variants (size, colour…) with their own price and stock.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          url: { type: ['string', 'null'] },
          price: NUM_OR_NULL,
          regular_price: NUM_OR_NULL,
          in_stock: { type: 'boolean' },
          stock_status: { type: 'string', enum: ['instock', 'onbackorder', 'outofstock', 'unknown'] },
          attributes: { type: 'object', additionalProperties: { type: 'string' } },
          image: { type: ['string', 'null'] },
        },
        required: ['id', 'name', 'price', 'in_stock'],
      },
    },
    data_as_of: DATA_AS_OF,
  },
  required: [...PRODUCT_REQUIRED, 'description', 'attributes', 'images'],
};
const CATEGORIES_OUTPUT = {
  type: 'object',
  properties: {
    count: { type: 'integer', description: 'Categories returned on this page.' },
    page: { type: 'integer' },
    per_page: { type: 'integer' },
    total: { ...INT_OR_NULL, description: 'Non-empty categories matching the filters, counted by the store.' },
    total_pages: INT_OR_NULL,
    data_as_of: DATA_AS_OF,
    categories: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, name: { type: 'string' }, slug: { type: 'string' }, parent: { type: 'integer' }, count: { type: 'integer' }, url: { type: 'string' } },
        required: ['id', 'name', 'slug', 'parent', 'count', 'url'],
      },
    },
  },
  required: ['count', 'page', 'per_page', 'total', 'total_pages', 'categories'],
};

const SUMMARY_LIST = { type: 'array', items: { type: 'object', properties: PRODUCT_PROPERTIES, required: PRODUCT_REQUIRED } };
const BATCH_OUTPUT = {
  type: 'object',
  properties: {
    data_as_of: DATA_AS_OF,
    returned: { type: 'integer' },
    products: { type: 'array', items: { type: 'object', properties: { ...DETAIL_OUTPUT.properties, variants_total: { type: 'integer' } }, required: PRODUCT_REQUIRED } },
    not_found: { type: 'array', items: { type: ['integer', 'string'] } },
  },
  required: ['returned', 'products', 'not_found'],
};
const SIMILAR_OUTPUT = {
  type: 'object',
  properties: {
    data_as_of: DATA_AS_OF,
    base: { type: 'object', properties: PRODUCT_PROPERTIES },
    method: { type: 'string', enum: ['category_price', 'meaning'], description: 'category_price: same category, close in price; meaning: nearest by meaning (semantic index).' },
    returned: { type: 'integer' },
    products: SUMMARY_LIST,
  },
  required: ['base', 'method', 'returned', 'products'],
};
const COUNTED = { type: 'array', items: { type: 'object', properties: { value: { type: 'string' }, count: { type: 'integer' } }, required: ['value', 'count'] } };
const FACETS_OUTPUT = {
  type: 'object',
  properties: {
    data_as_of: DATA_AS_OF,
    total_products: { type: 'integer' },
    price: { type: 'object', properties: { min: NUM_OR_NULL, max: NUM_OR_NULL, currency: { type: 'string' } } },
    stock: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Products per stock status.' },
    categories: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, slug: { type: 'string' }, url: { type: 'string' }, count: { type: 'integer' } } } },
    colors: COUNTED,
    sizes: COUNTED,
    materials: COUNTED,
  },
  required: ['total_products', 'price', 'stock', 'categories', 'colors', 'sizes', 'materials'],
};
const CHANGE_ITEM = { type: 'object', properties: { ...PRODUCT_PROPERTIES, old_price: NUM_OR_NULL, new_price: NUM_OR_NULL, change_percent: { type: 'number' }, changed_at: { type: 'string' }, changed_variant_id: { type: 'integer' } } };
const CHANGES_OUTPUT = {
  type: 'object',
  properties: {
    data_as_of: DATA_AS_OF,
    since: { type: 'string' },
    price_drops: { type: 'array', items: CHANGE_ITEM },
    price_increases: { type: 'array', items: CHANGE_ITEM },
    new_products: { type: 'array', items: { type: 'object', properties: { ...PRODUCT_PROPERTIES, first_seen_at: { type: 'string' } } } },
    note: { type: 'string' },
  },
  required: ['since', 'price_drops', 'price_increases', 'new_products'],
};

const quoted = (list) => list.map((v) => `'${v}'`).join(', ');

/** Validate, then normalize: what the transform returns is what gets cached. */
const transform = (check, normalize) => (raw) => {
  const problem = check(raw);
  if (problem) {
    throw unexpected(problem);
  }
  return normalize(raw);
};

/**
 * Builds the tool list for a normalized config. `api` is the Store API client; `mirror` the D1 reader
 * (createMirror), used instead of `api` when catalog.mirror is enabled.
 */
export function buildTools(cfg, api, mirror = null, semantic = null) {
  const { brand } = cfg;
  const ex = cfg.examples;
  const money = cfg.currency.code;
  const orderby = cfg.catalog.orderby;
  const toMinorUnits = (amount, name) => {
    const units = Math.round(amount * 10 ** cfg.currency.minorUnit);
    if (!Number.isSafeInteger(units)) {
      throw new ToolError(`${name} is too large.`);
    }
    return units;
  };
  const describe = (name, fallback) => cfg.tools[name]?.description ?? fallback;
  const hiddenCategories = new Set(cfg.catalog.excludeCategoryIds);
  const fromMirror = cfg.catalog.mirror.enabled;
  if (fromMirror && !mirror) {
    throw new Error('catalog.mirror is enabled but no mirror reader was given');
  }
  const copyNote = cfg.catalog.copyNote;
  const fromFeed = cfg.catalog.source === 'feed';
  const semanticOn = Boolean(fromMirror && semantic?.enabled);
  const variantFilterProperties = fromFeed
    ? {
        color: { type: 'string', maxLength: 60, description: 'Optional colour, checked on the same variant as the price and stock filters (e.g. "anthracite").' },
        size: { type: 'string', maxLength: 60, description: 'Optional size, checked on the same variant (e.g. "160x200").' },
        material: { type: 'string', maxLength: 60, description: 'Optional material, checked on the same variant (e.g. "velvet").' },
      }
    : {};
  /** Search filters of the catalog copy from tool arguments (shared by search and facets). */
  const mirrorFilter = (a) => {
    if (a.min_price !== undefined && a.max_price !== undefined && a.min_price > a.max_price) {
      throw new ToolError(`min_price (${a.min_price}) must not be greater than max_price (${a.max_price}).`);
    }
    const skus = a.sku ? a.sku.split(',') : undefined;
    if (skus && skus.length > 1) {
      skus.push(a.sku); // like the Store API: the whole string is tried as one SKU too
    }
    return {
      terms: a.query ? searchTerms(a.query) : [],
      searchMode: Boolean(a.query),
      category: a.category ? categoryRef(a.category) : undefined,
      skus,
      minPrice: a.min_price !== undefined ? toMinorUnits(a.min_price, 'min_price') : undefined,
      maxPrice: a.max_price !== undefined ? toMinorUnits(a.max_price, 'max_price') : undefined,
      inStockOnly: a.in_stock_only === true,
      onSale: a.on_sale,
      purchasableOnly: cfg.catalog.hideUnpurchasable,
      color: a.color,
      size: a.size,
      material: a.material,
    };
  };
  const rankByMeaning = async (ctx, text) => {
    try {
      return await semantic.rank(ctx.env, text, 100);
    } catch (error) {
      throw new UpstreamError(`search by meaning did not answer (${String(error?.message ?? error).slice(0, 120)})`, { retryable: true, code: 'semantic_error' });
    }
  };
  /** Times a mirror read for the usage log. */
  const timed = async (trace, read) => {
    const started = Date.now();
    try {
      return await read();
    } finally {
      if (trace) {
        trace.source = 'mirror';
        trace.dbMs = Date.now() - started;
      }
    }
  };
  const categoryRef = (value) => {
    if (/^\d+$/.test(value)) {
      return { id: Number(value) };
    }
    const slug = sanitizeSlug(value);
    if (!slug) {
      throw new ToolError(`category "${value}" is not a category ID or slug.`);
    }
    return { slug };
  };
  const summaries = transform(expectProductList, (list) => list.map((p) => formatSummary(p, cfg)));
  const fullList = transform(expectProductList, (list) => list.map((p) => formatFull(p, cfg)));
  const oneProduct = transform(expectProduct, (p) => formatFull(p, cfg));
  const categoryList = transform(expectCategoryList, (list) => list.filter((c) => c.count > 0 && !hiddenCategories.has(c.id)).map((c) => formatCategory(c, cfg)));
  const tools = [];

  tools.push({
    name: 'search_products',
    title: 'Search products',
    description: describe(
      'search_products',
      (fromMirror ? `Search the ${brand} catalog (${copyNote}; data_as_of tells when the data was produced).` : `Search the live ${brand} catalog (WooCommerce Store API).`) +
        ` Returns product ID, name, price in ${money}, sale price, stock status, purchasability, short description, categories, image and URL.` +
        (cfg.catalog.hideUnpurchasable ? ' Products that cannot be bought online (no price, catalogue-only) are left out.' : ''),
    ),
    annotations: { title: 'Search products', ...READ_ONLY },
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
        sku: { type: 'string', maxLength: 100, description: 'Optional exact SKU (several separated by commas).' },
        min_price: { type: 'number', minimum: 0, maximum: PRICE_MAX, description: `Optional minimum price in ${money}.` },
        max_price: { type: 'number', minimum: 0, maximum: PRICE_MAX, description: `Optional maximum price in ${money}.` },
        in_stock_only: { type: 'boolean', description: 'If true, only return in-stock products (default: false).' },
        on_sale: { type: 'boolean', description: 'If true, only products on sale; if false, only products not on sale.' },
        ...variantFilterProperties,
        ...(semanticOn
          ? {
              match: {
                type: 'string',
                enum: ['keyword', 'meaning'],
                description: "keyword (default): every word of the query must occur. meaning: the products closest in meaning to the query (e.g. 'comfortable sofa bed for a small flat'), then the other filters, best match first.",
              },
            }
          : {}),
        orderby: { type: 'string', enum: orderby, description: `Sort field (default: ${orderby.includes('popularity') ? 'popularity' : orderby[0]}).` },
        order: { type: 'string', enum: ['asc', 'desc'], description: 'Sort direction (default: desc for popularity/date, asc for price/title).' },
        per_page: { type: 'integer', minimum: 1, maximum: SEARCH_PER_PAGE_MAX, description: `Number of products to return (1–${SEARCH_PER_PAGE_MAX}, default: ${SEARCH_PER_PAGE_DEFAULT}).` },
        page: { type: 'integer', minimum: 1, maximum: SEARCH_PAGE_MAX, description: 'Page number (default: 1).' },
      },
      additionalProperties: false,
    },
    outputSchema: SEARCH_OUTPUT,
    async run(a, ctx, trace) {
      if (a.min_price !== undefined && a.max_price !== undefined && a.min_price > a.max_price) {
        throw new ToolError(`min_price (${a.min_price}) must not be greater than max_price (${a.max_price}).`);
      }
      const perPage = a.per_page ?? SEARCH_PER_PAGE_DEFAULT;
      const page = a.page ?? 1;
      const sort = a.orderby ?? (orderby.includes('popularity') ? 'popularity' : orderby[0]);
      const order = a.order ?? (sort === 'price' || sort === 'title' ? 'asc' : 'desc');
      if (fromMirror) {
        const f = mirrorFilter(a);
        let rankIds;
        if (a.match === 'meaning') {
          if (!a.query) {
            throw new ToolError("match 'meaning' needs a query.");
          }
          rankIds = await rankByMeaning(ctx, a.query);
          f.terms = [];
        }
        const r = await timed(trace, () => mirror.searchProducts(ctx, { ...f, rankIds, nameFirst: a.orderby === undefined, sort, order, limit: perPage, offset: (page - 1) * perPage }));
        const totalPages = Math.ceil(r.total / perPage);
        const result = { total_matches: r.total, page, per_page: perPage, total_pages: totalPages, returned: r.products.length, data_as_of: r.asOf, products: r.products };
        if (rankIds) {
          result.match = 'meaning';
        }
        if (page > totalPages) {
          result.note = totalPages === 0 ? 'No products match these filters.' : `Page ${page} is past the last page (${totalPages}).`;
        }
        return result;
      }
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
      if (a.sku) {
        params.set('sku', a.sku);
      }
      // The Store API takes prices in the currency's smallest unit. Asking for at least 1 unit leaves out
      // zero-price (catalogue-only) products upstream, so totals and pagination stay correct.
      const minUnits = a.min_price !== undefined ? toMinorUnits(a.min_price, 'min_price') : 0;
      const floor = cfg.catalog.hideUnpurchasable ? Math.max(1, minUnits) : minUnits;
      if (floor > 0) {
        params.set('min_price', String(floor));
      }
      if (a.max_price !== undefined) {
        params.set('max_price', String(toMinorUnits(a.max_price, 'max_price')));
      }
      if (a.in_stock_only) {
        params.set('stock_status', 'instock');
      }
      if (a.on_sale !== undefined) {
        params.set('on_sale', String(a.on_sale));
      }
      params.set('orderby', sort);
      params.set('order', order);
      // Same visibility as the storefront: searches show "search" products, browsing shows "catalog" ones.
      // Without it the Store API also returns products whose catalog visibility is "hidden".
      params.set('catalog_visibility', a.query ? 'search' : 'catalog');
      params.set('_fields', SUMMARY_FIELDS.join(','));

      const { data, total, totalPages } = await api.get(`/products?${params}`, 60, ctx, summaries, trace);
      let products = data;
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
    title: 'Product details',
    description: describe(
      'get_product_details',
      fromMirror
        ? `Fetch full details of a single ${brand} product (${copyNote}) by numeric WooCommerce product ID, variant ID or URL slug${fromFeed ? ', including its variants with their own prices, stock status and attributes' : ''}. Give either id or slug (id wins if both are given).`
        : `Fetch full live details of a single ${brand} product by numeric WooCommerce product ID or URL slug. Give either id or slug (id wins if both are given).`,
    ),
    annotations: { title: 'Product details', ...READ_ONLY },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1, description: `Numeric WooCommerce product ID${ex.productId ? ` (e.g. ${ex.productId})` : ''}.` },
        slug: { type: 'string', maxLength: 200, description: `Product URL slug${ex.productSlug ? ` (e.g. '${ex.productSlug}')` : ''}.` },
      },
      additionalProperties: false,
    },
    outputSchema: DETAIL_OUTPUT,
    async run(a, ctx, trace) {
      if (fromMirror) {
        let lookup;
        if (a.id !== undefined) {
          lookup = { id: a.id };
        } else if (a.slug) {
          const slug = sanitizeSlug(a.slug);
          if (!slug) {
            throw new ToolError(`"${a.slug}" is not a valid product slug.`);
          }
          lookup = { slug };
        } else {
          throw new ToolError("Provide either a numeric 'id' or a product 'slug'.");
        }
        const r = await timed(trace, () => mirror.productDetails(ctx, lookup));
        if (!r.product) {
          throw new ToolError(lookup.id !== undefined ? `No product found with id ${lookup.id}.` : `No product found with slug "${lookup.slug}".`);
        }
        return { ...r.product, data_as_of: r.asOf };
      }
      const fields = `_fields=${DETAIL_FIELDS.join(',')}`;
      if (a.id !== undefined) {
        try {
          const { data } = await api.get(`/products/${a.id}?${fields}`, 60, ctx, oneProduct, trace);
          return data;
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
        const { data } = await api.get(`/products?slug=${encodeURIComponent(slug)}&per_page=1&${fields}`, 60, ctx, fullList, trace);
        if (!data.length) {
          throw new ToolError(`No product found with slug "${slug}".`);
        }
        return data[0];
      }
      throw new ToolError("Provide either a numeric 'id' or a product 'slug'.");
    },
  });

  tools.push({
    name: 'list_categories',
    title: 'List categories',
    description: describe(
      'list_categories',
      `List active ${brand} ${cfg.catalog.description} categories with ${fromMirror ? 'product counts (products in the catalog, including subcategories)' : 'live product counts'} and URLs. Without filters it lists the top-level categories; pass parent to go one level down, search to find a category by name at any level, and page to walk through long lists.`,
    ),
    annotations: { title: 'List categories', ...READ_ONLY },
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', maxLength: 80, description: `Optional category name filter, any level${ex.categorySearch ? ` (e.g. ${quoted(ex.categorySearch)})` : ''}.` },
        parent: { type: 'integer', minimum: 0, description: 'Parent category ID; 0 = top level (the default when search is not given).' },
        per_page: { type: 'integer', minimum: 1, maximum: CATEGORIES_PER_PAGE_MAX, description: `Categories per page (1–${CATEGORIES_PER_PAGE_MAX}, default: ${CATEGORIES_PER_PAGE_DEFAULT}).` },
        page: { type: 'integer', minimum: 1, maximum: 100, description: 'Page number (default: 1).' },
      },
      additionalProperties: false,
    },
    outputSchema: CATEGORIES_OUTPUT,
    async run(a, ctx, trace) {
      const perPage = a.per_page ?? CATEGORIES_PER_PAGE_DEFAULT;
      const page = a.page ?? 1;
      const parent = a.parent ?? (a.search ? undefined : 0);
      if (fromMirror) {
        const r = await timed(trace, () =>
          mirror.listCategories(ctx, { search: a.search, parent, excludeIds: cfg.catalog.excludeCategoryIds, limit: perPage, offset: (page - 1) * perPage }),
        );
        return { count: r.categories.length, page, per_page: perPage, total: r.total, total_pages: Math.ceil(r.total / perPage), data_as_of: r.asOf, categories: r.categories };
      }
      const params = new URLSearchParams({ per_page: String(perPage), page: String(page), hide_empty: 'true' });
      if (a.search) {
        params.set('search', a.search);
      }
      if (parent !== undefined) {
        params.set('parent', String(parent));
      }
      params.set('_fields', CATEGORY_FIELDS.join(','));
      const { data: categories, total, totalPages } = await api.get(`/products/categories?${params}`, 600, ctx, categoryList, trace);
      return { count: categories.length, page, per_page: perPage, total, total_pages: totalPages, categories };
    },
  });

  if (fromMirror) {
    const filterProperties = (props) => {
      const out = {};
      for (const key of ['query', 'category', 'sku', 'min_price', 'max_price', 'in_stock_only', 'on_sale', 'color', 'size', 'material']) {
        if (props[key]) {
          out[key] = props[key];
        }
      }
      return out;
    };
    const searchProps = tools[0].inputSchema.properties;

    tools.push({
      name: 'get_products',
      title: 'Several products',
      description: `Fetch up to ${BATCH_MAX} ${brand} products at once by product ID, variant ID or URL slug, e.g. to compare them: price (range), stock status, attributes, a short description and up to ${BATCH_VARIANTS} variants each. Use get_product_details for every variant and the full description.`,
      annotations: { title: 'Several products', ...READ_ONLY },
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: BATCH_MAX, description: 'Product or variant IDs.' },
          slugs: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: BATCH_MAX, description: 'Product URL slugs.' },
        },
        additionalProperties: false,
      },
      outputSchema: BATCH_OUTPUT,
      async run(a, ctx, trace) {
        const ids = a.ids ?? [];
        const slugs = (a.slugs ?? []).map((x) => sanitizeSlug(x)).filter(Boolean);
        if (!ids.length && !slugs.length) {
          throw new ToolError('Provide ids and/or slugs.');
        }
        if (ids.length + slugs.length > BATCH_MAX) {
          throw new ToolError(`At most ${BATCH_MAX} products per call (got ${ids.length + slugs.length}).`);
        }
        const loaded = await timed(trace, () => mirror.loadProducts(ctx, { ids, slugs }));
        const products = [];
        const notFound = [];
        const seen = new Set();
        for (const input of [...ids, ...slugs]) {
          const pid = loaded.resolve(input);
          if (pid === null) {
            notFound.push(input);
            continue;
          }
          if (seen.has(pid)) {
            continue;
          }
          seen.add(pid);
          const { variants, description, ...rest } = loaded.products.get(pid).detail;
          products.push({
            ...rest,
            description: String(description ?? '').slice(0, BATCH_DESCRIPTION),
            ...(variants ? { variants: variants.slice(0, BATCH_VARIANTS), variants_total: variants.length } : {}),
          });
        }
        return { data_as_of: loaded.asOf, returned: products.length, products, not_found: notFound };
      },
    });

    tools.push({
      name: 'find_similar_products',
      title: 'Similar products',
      description: semanticOn
        ? `Products similar to a ${brand} product (by product or variant ID): nearest by meaning in the catalog, e.g. alternatives to an out-of-stock item.`
        : `Products similar to a ${brand} product (by product or variant ID): same category (then its parent), within half to double its price, closest in price first, e.g. alternatives to an out-of-stock item.`,
      annotations: { title: 'Similar products', ...READ_ONLY },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', minimum: 1, description: 'Product or variant ID.' },
          per_page: { type: 'integer', minimum: 1, maximum: SEARCH_PER_PAGE_MAX, description: 'Number of products (default 5).' },
          in_stock_only: { type: 'boolean', description: 'Only products in stock (default true).' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      outputSchema: SIMILAR_OUTPUT,
      async run(a, ctx, trace) {
        if (a.id === undefined) {
          throw new ToolError("Provide the product's 'id'.");
        }
        let rankIds = null;
        if (semanticOn) {
          rankIds = await semantic.neighbors(ctx.env, a.id, 50).catch(() => null);
        }
        const r = await timed(trace, () =>
          mirror.similar(ctx, { id: a.id, limit: a.per_page ?? 5, inStockOnly: a.in_stock_only !== false, purchasableOnly: cfg.catalog.hideUnpurchasable, rankIds }),
        );
        if (!r.base) {
          throw new ToolError(`No product found with id ${a.id}.`);
        }
        return { data_as_of: r.asOf, base: r.base, method: r.method, returned: r.products.length, products: r.products };
      },
    });

    tools.push({
      name: 'get_catalog_facets',
      title: 'Catalog overview',
      description: `What the ${brand} catalog offers for a set of filters (same filters as search_products): number of products, price range, stock, top categories${fromFeed ? ', and the colours, sizes and materials available (each with its number of products)' : ''}. Use it to narrow a search before listing products.`,
      annotations: { title: 'Catalog overview', ...READ_ONLY },
      inputSchema: {
        type: 'object',
        properties: { ...filterProperties(searchProps), top: { type: 'integer', minimum: 1, maximum: 30, description: 'Values per list (default 15).' } },
        additionalProperties: false,
      },
      outputSchema: FACETS_OUTPUT,
      async run(a, ctx, trace) {
        const r = await timed(trace, () => mirror.facets(ctx, mirrorFilter(a), a.top ?? 15));
        const { asOf, ...rest } = r;
        return { data_as_of: asOf, ...rest };
      },
    });

    tools.push({
      name: 'get_catalog_changes',
      title: 'Price changes and new products',
      description: `Recent changes in the ${brand} catalog: the biggest price drops and increases, and newly listed products, over the last N days.`,
      annotations: { title: 'Price changes and new products', ...READ_ONLY },
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 90, description: 'Look-back window in days (default 7).' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Products per list (default 10).' },
        },
        additionalProperties: false,
      },
      outputSchema: CHANGES_OUTPUT,
      async run(a, ctx, trace) {
        const since = Date.now() - (a.days ?? 7) * 86400e3;
        const r = await timed(trace, () => mirror.changes(ctx, { since, limit: a.limit ?? 10 }));
        return {
          data_as_of: r.asOf,
          since: new Date(since).toISOString(),
          price_drops: r.price_drops,
          price_increases: r.price_increases,
          new_products: r.new_products,
          note: 'History starts when the catalog copy is first published; the products of that first copy are not listed as new.',
        };
      },
    });
  }

  if (cfg.storeInfo) {
    const always = Object.hasOwn(cfg.storeInfo, cfg.storeInfoAlwaysInclude) ? cfg.storeInfoAlwaysInclude : null;
    const topics = Object.keys(cfg.storeInfo).filter((k) => k !== always);
    tools.push({
      name: 'get_store_info',
      title: 'Store information',
      description: describe('get_store_info', `Get verified ${brand} store information${topics.length ? ` (${topics.join(', ')})` : ''}.`),
      annotations: { title: 'Store information', ...READ_ONLY },
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', enum: ['all', ...topics], description: 'Information topic (default: all).' },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object', additionalProperties: true },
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
