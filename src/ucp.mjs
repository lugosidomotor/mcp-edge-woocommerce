/**
 * UCP (Universal Commerce Protocol, version 2026-08-25) catalog capabilities, served from the catalog copy:
 *  - dev.ucp.shopping.catalog.search → MCP tool search_catalog
 *  - dev.ucp.shopping.catalog.lookup → MCP tools lookup_catalog and get_product
 * on their own MCP endpoint (/ucp/mcp), advertised by the business profile at /.well-known/ucp.
 * Cart, checkout and payments are not offered (the profile says so: no such capabilities, no payment
 * handlers); agents send buyers to the product URL.
 *
 * Wire format notes:
 *  - Every call carries arguments.meta["ucp-agent"].profile (an https URL) and arguments.catalog.
 *  - Amounts are integers in ISO 4217 minor units of the currency (HUF has 2: 49 900 Ft → 4990000),
 *    independent of the decimals the shop uses.
 *  - Business outcomes (not found, catalog temporarily unavailable, bad input) are UCP responses with
 *    ucp.status "error" and messages, not transport errors.
 */
import { fold } from './mirror.mjs';
import { ToolError } from './tools.mjs';
import { UpstreamError } from './store-api.mjs';

export const UCP_VERSION = '2026-08-25';
export const CAP_SEARCH = 'dev.ucp.shopping.catalog.search';
export const CAP_LOOKUP = 'dev.ucp.shopping.catalog.lookup';
export const UCP_PATHS = ['/ucp/mcp', '/ucp/mcp/'];
const SEARCH_LIMIT_MAX = 50;
const LOOKUP_MAX = 50;
const VARIANTS_IN_SEARCH = 10;
const VARIANTS_IN_GET = 50;
const OPTION_NAMES = { color: 'Color', size: 'Size', material: 'Material' };

// ISO 4217 minor units that differ from 2 (the ISO list, not CLDR: Intl says HUF has 0 digits, ISO says 2).
const ISO_DIGITS = {
  0: ['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'],
  3: ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'],
  4: ['CLF', 'UYW'],
};

/** Decimals of a currency's ISO 4217 minor unit. */
export function isoDigits(currency) {
  for (const [digits, codes] of Object.entries(ISO_DIGITS)) {
    if (codes.includes(currency)) {
      return Number(digits);
    }
  }
  return 2;
}

/** The business profile served at /.well-known/ucp. */
export function ucpProfile(cfg) {
  const spec = (path) => `https://ucp.dev/${UCP_VERSION}/specification/${path}`;
  const schema = (path) => `https://ucp.dev/${UCP_VERSION}/${path}`;
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        'dev.ucp.shopping': [
          {
            version: UCP_VERSION,
            spec: spec('overview'),
            transport: 'mcp',
            schema: schema('services/shopping/mcp.openrpc.json'),
            endpoint: `${cfg.siteUrl}${UCP_PATHS[0]}`,
          },
        ],
      },
      capabilities: {
        [CAP_SEARCH]: [{ version: UCP_VERSION, spec: spec('shopping/catalog/search'), schema: schema('schemas/shopping/catalog_search.json') }],
        [CAP_LOOKUP]: [{ version: UCP_VERSION, spec: spec('shopping/catalog/lookup'), schema: schema('schemas/shopping/catalog_lookup.json') }],
      },
      payment_handlers: {},
    },
  };
}

const ucpMeta = (status) => ({
  version: UCP_VERSION,
  ...(status ? { status } : {}),
  capabilities: { [CAP_SEARCH]: [{ version: UCP_VERSION }], [CAP_LOOKUP]: [{ version: UCP_VERSION }] },
});

const errorResponse = (code, content, severity = 'unrecoverable') => ({ ucp: ucpMeta('error'), messages: [{ type: 'error', code, content, severity }] });

class UcpInputError extends Error {}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Checks the envelope every UCP call must carry; returns the catalog request object. */
function envelope(a) {
  const profile = a.meta?.['ucp-agent']?.profile;
  if (typeof profile !== 'string' || !/^https:\/\/\S+$/.test(profile)) {
    throw new UcpInputError('meta["ucp-agent"].profile (the agent\'s https profile URL) is required on every UCP request.');
  }
  if (!isRecord(a.catalog)) {
    throw new UcpInputError('catalog (the request object) is required.');
  }
  return a.catalog;
}

/**
 * Builds the three UCP tools over the mirror reader.
 */
export function buildUcpTools(cfg, mirror) {
  const currency = cfg.currency.code;
  const digits = isoDigits(currency);
  const shopScale = 10 ** cfg.currency.minorUnit;
  const money = (major) => (major === null || major === undefined ? null : { amount: Math.round(major * 10 ** digits), currency });
  const fromShopMinor = (minor) => (minor === null || minor === undefined ? null : minor / shopScale);
  const toShopMinor = (isoAmount) => Math.round((isoAmount / 10 ** digits) * shopScale);
  const available = (status) => status === 'instock' || status === 'onbackorder';

  const variantOptions = (v) =>
    Object.entries(JSON.parse(v.attrs || '{}'))
      .filter(([k, label]) => OPTION_NAMES[k] && label)
      .map(([k, label]) => ({ name: OPTION_NAMES[k], label }));

  function toVariant(v, detail, extra = {}) {
    const price = fromShopMinor(v.price_min);
    const regular = fromShopMinor(v.regular);
    return {
      id: String(v.variant_id),
      title: v.title,
      description: { plain: detail.short_description || detail.name },
      price: money(price),
      ...(v.on_sale && regular !== null && regular > price ? { list_price: money(regular) } : {}),
      ...(v.sku ? { sku: v.sku } : {}),
      ...(v.url ? { url: v.url } : {}),
      availability: { available: available(v.stock_status) },
      options: variantOptions(v),
      ...(v.image ? { media: [{ type: 'image', url: v.image }] } : {}),
      ...extra,
    };
  }

  function productOptions(variants) {
    const options = new Map();
    for (const v of variants) {
      for (const o of variantOptions(v)) {
        if (!options.has(o.name)) {
          options.set(o.name, []);
        }
        if (!options.get(o.name).includes(o.label)) {
          options.get(o.name).push(o.label);
        }
      }
    }
    return [...options].map(([name, labels]) => ({ name, values: labels.map((label) => ({ label })) }));
  }

  /** A UCP product from a loaded product ({ row, detail, variants }) and the variants to include. */
  function toProduct(loaded, variants, asOf) {
    const { detail, row } = loaded;
    const min = detail.price_range?.min ?? detail.price;
    const max = detail.price_range?.max ?? detail.price;
    const regulars = loaded.variants.map((v) => fromShopMinor(v.regular)).filter((x) => x !== null);
    const categories = [
      ...detail.categories.map((c) => ({ value: c.name, taxonomy: 'merchant' })),
      ...(row.google_category ? [{ value: String(row.google_category), taxonomy: 'google_product_category' }] : []),
    ];
    return {
      id: String(detail.id),
      ...(detail.slug ? { handle: detail.slug } : {}),
      title: detail.name,
      ...(detail.url ? { url: detail.url } : {}),
      description: { plain: detail.description || detail.short_description || detail.name },
      price_range: { min: money(min), max: money(max) },
      ...(detail.on_sale && regulars.length ? { list_price_range: { min: money(Math.min(...regulars)), max: money(Math.max(...regulars)) } } : {}),
      ...(categories.length ? { categories } : {}),
      ...(detail.images?.length ? { media: detail.images.map((url) => ({ type: 'image', url })) } : {}),
      ...(productOptions(loaded.variants).length ? { options: productOptions(loaded.variants) } : {}),
      variants,
      metadata: { stock_status: detail.stock_status, data_as_of: asOf },
    };
  }

  const featured = (variants) => variants.find((v) => v.stock_status === 'instock') ?? variants.find((v) => available(v.stock_status)) ?? variants[0];

  /** Runs a UCP operation: input problems and catalog outages become UCP error responses. */
  const guarded = (fn) => async (a, ctx, trace) => {
    try {
      return await fn(envelope(a), ctx, trace);
    } catch (error) {
      if (error instanceof UcpInputError || error instanceof ToolError) {
        return errorResponse('invalid_request', error.message);
      }
      if (error instanceof UpstreamError) {
        return errorResponse(error.retryable ? 'temporarily_unavailable' : 'unavailable', `The catalog could not answer: ${error.message}.`, error.retryable ? 'recoverable' : 'unrecoverable');
      }
      throw error;
    }
  };

  const ENVELOPE_SCHEMA = (catalogDescription) => ({
    type: 'object',
    properties: {
      meta: { type: 'object', description: 'UCP request metadata: { "ucp-agent": { "profile": "<https URL of the agent profile>" } }.' },
      catalog: { type: 'object', description: catalogDescription },
    },
    required: ['meta', 'catalog'],
    additionalProperties: false,
  });
  const OUTPUT = { type: 'object', additionalProperties: true };
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  return [
    {
      name: 'search_catalog',
      title: 'Search catalog (UCP)',
      description: `UCP ${CAP_SEARCH} (${UCP_VERSION}): search the ${cfg.brand} catalog. catalog: { query?, filters?: { categories?: [string], price?: { min?, max? } (ISO 4217 minor units of ${currency}) }, context?, pagination?: { cursor?, limit? (1–${SEARCH_LIMIT_MAX}, default 10) } }.`,
      annotations: { title: 'Search catalog (UCP)', ...annotations },
      inputSchema: ENVELOPE_SCHEMA('UCP search_request.'),
      outputSchema: OUTPUT,
      run: guarded(async (c, ctx) => {
        const filters = isRecord(c.filters) ? c.filters : {};
        const query = typeof c.query === 'string' ? c.query.trim().slice(0, 200) : '';
        const categories = Array.isArray(filters.categories) ? filters.categories.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20) : [];
        const price = isRecord(filters.price) ? filters.price : {};
        if (!query && !categories.length && price.min === undefined && price.max === undefined) {
          throw new UcpInputError('A search needs a query or filters.');
        }
        const messages = [];
        if (c.context?.currency && c.context.currency !== currency) {
          messages.push({ type: 'warning', code: 'currency_not_supported', content: `Prices are in ${currency}; ${c.context.currency} is not offered.` });
          if (price.min !== undefined || price.max !== undefined) {
            throw new UcpInputError(`filters.price must be in ${currency} (ISO 4217 minor units).`);
          }
        }
        for (const [key, value] of Object.entries(price)) {
          if (!['min', 'max'].includes(key) || !Number.isSafeInteger(value) || value < 0) {
            throw new UcpInputError('filters.price.min / max must be non-negative integers (ISO 4217 minor units).');
          }
        }
        const pagination = isRecord(c.pagination) ? c.pagination : {};
        const limit = pagination.limit === undefined ? 10 : pagination.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) {
          throw new UcpInputError(`pagination.limit must be an integer between 1 and ${SEARCH_LIMIT_MAX}.`);
        }
        let offset = 0;
        if (pagination.cursor !== undefined) {
          const m = /^o(\d{1,6})$/.exec(String(pagination.cursor));
          if (!m) {
            throw new UcpInputError('pagination.cursor is not a cursor this server issued.');
          }
          offset = Number(m[1]);
        }
        const filter = {
          terms: query ? query.split(/\s+/).map(fold).filter(Boolean).slice(0, 8) : [],
          searchMode: Boolean(query),
          categoryValues: categories,
          minPrice: price.min !== undefined ? toShopMinor(price.min) : undefined,
          maxPrice: price.max !== undefined ? toShopMinor(price.max) : undefined,
          purchasableOnly: cfg.catalog.hideUnpurchasable,
          nameFirst: true,
          sort: cfg.catalog.orderby.includes('popularity') ? 'popularity' : 'date',
          order: 'desc',
          limit,
          offset,
        };
        // Matches and their variants come from two reads; a snapshot published in between can remove a
        // product: read again once, then leave out whatever is still missing.
        let r;
        let loaded;
        for (let attempt = 0; attempt < 2; attempt++) {
          r = await mirror.searchProducts(ctx, filter);
          loaded = await mirror.loadProducts(ctx, { ids: r.products.map((p) => p.id) });
          if (r.products.every((p) => loaded.products.has(p.id)) || attempt === 1) {
            break;
          }
        }
        const products = r.products
          .filter((p) => loaded.products.has(p.id))
          .map((p) => {
            const item = loaded.products.get(p.id);
            const matching = new Set((p.matching_variant_ids ?? []).map(Number));
            // The featured (first) variant is one that matches the search, when the search was about variants.
            const eligible = matching.size ? item.variants.filter((v) => matching.has(v.variant_id)) : item.variants;
            const pool = eligible.length ? eligible : item.variants;
            const lead = featured(pool);
            return toProduct(item, [lead, ...pool.filter((v) => v !== lead)].slice(0, VARIANTS_IN_SEARCH).map((v) => toVariant(v, item.detail)), r.asOf);
          });
        const hasNext = offset + limit < r.total;
        return {
          ucp: ucpMeta(),
          products,
          pagination: { has_next_page: hasNext, ...(hasNext ? { cursor: `o${offset + limit}` } : {}), total_count: r.total },
          ...(messages.length ? { messages } : {}),
        };
      }),
    },
    {
      name: 'lookup_catalog',
      title: 'Look up products (UCP)',
      description: `UCP ${CAP_LOOKUP} (${UCP_VERSION}): up to ${LOOKUP_MAX} ${cfg.brand} products by product ID, variant ID or handle. catalog: { ids: [string] }. Each returned variant says which input it answers (inputs: exact / featured).`,
      annotations: { title: 'Look up products (UCP)', ...annotations },
      inputSchema: ENVELOPE_SCHEMA('UCP lookup_request: { ids: [string] }.'),
      outputSchema: OUTPUT,
      run: guarded(async (c, ctx) => {
        if (!Array.isArray(c.ids) || !c.ids.length || !c.ids.every((x) => typeof x === 'string' && x.length <= 200)) {
          throw new UcpInputError('catalog.ids must be a non-empty array of strings.');
        }
        if (c.ids.length > LOOKUP_MAX) {
          throw new UcpInputError(`At most ${LOOKUP_MAX} ids per lookup.`);
        }
        const numeric = c.ids.filter((x) => /^\d{1,15}$/.test(x)).map(Number);
        const handles = c.ids.filter((x) => !/^\d{1,15}$/.test(x)).map((x) => x.toLowerCase());
        const loaded = await mirror.loadProducts(ctx, { ids: numeric, slugs: handles });
        const out = new Map();
        const messages = [];
        if (c.filters !== undefined) {
          messages.push({ type: 'warning', code: 'filters_not_applied', content: 'Lookup returns the requested products; filters are not applied.' });
        }
        for (const input of c.ids) {
          const key = /^\d{1,15}$/.test(input) ? Number(input) : input.toLowerCase();
          const pid = loaded.resolve(key);
          if (pid === null) {
            messages.push({ type: 'info', code: 'not_found', content: input });
            continue;
          }
          const item = loaded.products.get(pid);
          const exact = typeof key === 'number' && key !== pid ? item.variants.find((v) => v.variant_id === key) : null;
          const variant = exact ?? featured(item.variants);
          const entry = out.get(pid) ?? { item, variants: new Map() };
          const current = entry.variants.get(variant.variant_id) ?? { row: variant, inputs: [] };
          current.inputs.push({ id: input, match: exact ? 'exact' : 'featured' });
          entry.variants.set(variant.variant_id, current);
          out.set(pid, entry);
        }
        const products = [...out.values()].map(({ item, variants }) => toProduct(item, [...variants.values()].map(({ row, inputs }) => toVariant(row, item.detail, { inputs })), loaded.asOf));
        return { ucp: ucpMeta(), products, ...(messages.length ? { messages } : {}) };
      }),
    },
    {
      name: 'get_product',
      title: 'Product with variant selection (UCP)',
      description: `UCP ${CAP_LOOKUP} (${UCP_VERSION}): one ${cfg.brand} product by product ID, variant ID or handle, with variant selection. catalog: { id, selected?: [{ name, label }], preferences?: [option names, most important first] }. The response says which options exist and are available for the current selection.`,
      annotations: { title: 'Product with variant selection (UCP)', ...annotations },
      inputSchema: ENVELOPE_SCHEMA('UCP get_product_request: { id, selected?, preferences? }.'),
      outputSchema: OUTPUT,
      run: guarded(async (c, ctx) => {
        if (typeof c.id !== 'string' || !c.id || c.id.length > 200) {
          throw new UcpInputError('catalog.id must be a product ID, variant ID or handle (string).');
        }
        const key = /^\d{1,15}$/.test(c.id) ? Number(c.id) : c.id.toLowerCase();
        const loaded = await mirror.loadProducts(ctx, typeof key === 'number' ? { ids: [key] } : { slugs: [key] });
        const pid = loaded.resolve(key);
        if (pid === null) {
          return errorResponse('not_found', `Product not found: ${c.id}`);
        }
        const item = loaded.products.get(pid);
        const variants = item.variants;
        const pinned = typeof key === 'number' && key !== pid ? variants.find((v) => v.variant_id === key) : null;
        const names = new Map(productOptions(variants).map((o) => [o.name.toLowerCase(), o.name]));
        const optionOf = (v, name) => variantOptions(v).find((o) => o.name === name)?.label;
        const matches = (v, selection) => selection.every((s) => fold(optionOf(v, s.name) ?? '') === fold(s.label));
        let selection = [];
        if (pinned) {
          selection = variantOptions(pinned); // a variant ID wins over `selected`
        } else if (Array.isArray(c.selected)) {
          const seen = new Set();
          for (const s of c.selected) {
            const name = isRecord(s) ? names.get(String(s.name ?? '').toLowerCase()) : null;
            if (name && typeof s.label === 'string' && !seen.has(name)) {
              seen.add(name);
              selection.push({ name, label: s.label });
            }
          }
          // Relax: drop options not in `preferences` first, then the preferences from the end.
          const prefs = Array.isArray(c.preferences) ? c.preferences.map((n) => names.get(String(n).toLowerCase())).filter(Boolean) : [];
          const dropOrder = [...selection.map((s) => s.name).filter((n) => !prefs.includes(n)), ...[...prefs].reverse()];
          while (selection.length && !variants.some((v) => matches(v, selection))) {
            const drop = dropOrder.shift();
            selection = drop ? selection.filter((s) => s.name !== drop) : selection.slice(0, -1);
          }
        }
        const matching = variants.filter((v) => matches(v, selection));
        const lead = pinned ?? featured(matching.length ? matching : variants);
        const chosen = [lead, ...matching.filter((v) => v !== lead)].slice(0, VARIANTS_IN_GET);
        const product = toProduct(item, chosen.map((v) => toVariant(v, item.detail)), loaded.asOf);
        if (product.options) {
          product.options = product.options.map((o) => ({
            name: o.name,
            values: o.values.map((value) => {
              const trial = [...selection.filter((s) => s.name !== o.name), { name: o.name, label: value.label }];
              const hits = variants.filter((v) => matches(v, trial));
              return { label: value.label, exists: hits.length > 0, available: hits.some((v) => available(v.stock_status)) };
            }),
          }));
          product.selected = selection;
        }
        return { ucp: ucpMeta(), product };
      }),
    },
  ];
}
