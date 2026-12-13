/**
 * Store configuration: validation and defaults.
 *
 * Everything store-specific (brand, legal data, addresses, the llms.txt texts, the store-info answers)
 * lives in `store.config.mjs`, which is not committed. `store.config.example.mjs` documents every field.
 * A config error is thrown at startup, so a broken config fails the deploy instead of serving junk.
 */
import { VERSION } from './version.mjs';

export const SORT_FIELDS = ['popularity', 'date', 'title', 'price'];

/**
 * Where the tools read the catalog:
 *  - feed (default): a D1 copy built from the store's product feed (Google / Meta RSS); the store's PHP is
 *    only asked for the category tree, and only when the feed has changed.
 *  - store-api: a D1 copy built by crawling the Store API on a schedule (for stores without a feed).
 *  - live: no copy; every uncached tool call reads the Store API (the 3.x behaviour).
 */
export const SOURCES = ['feed', 'store-api', 'live'];

// Sort fields offered by default. A product feed has no sales data, so no popularity there. In live mode
// price sorting is opt-in: on some stores an uncached price-sorted Store API query runs for a minute or more,
// and aborting it at the edge does not stop it at the origin; a D1 copy sorts by price at no cost.
export const DEFAULT_ORDERBY = Object.freeze({
  feed: ['date', 'price', 'title'],
  'store-api': ['popularity', 'date', 'title', 'price'],
  live: ['popularity', 'date', 'title'],
});

// Catalog mirror (D1): how often the scheduled sync runs. Each value maps to one cron expression.
export const MIRROR_SYNC_MINUTES = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440];

/** The cron expression for a sync interval from MIRROR_SYNC_MINUTES. */
export function syncCron(minutes) {
  if (minutes < 60) {
    return `*/${minutes} * * * *`;
  }
  return minutes === 1440 ? '0 3 * * *' : `0 */${minutes / 60} * * *`;
}

export class ConfigError extends Error {
  constructor(errors) {
    super(`Invalid store config:\n  - ${errors.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDocument = (v) => typeof v === 'string' || typeof v === 'function';

function slugify(text) {
  return String(text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function wwwVariant(origin) {
  const url = new URL(origin);
  url.hostname = url.hostname.startsWith('www.') ? url.hostname.slice(4) : `www.${url.hostname}`;
  return url.origin;
}

export function normalizeConfig(raw) {
  const errors = [];
  if (!isObject(raw)) {
    throw new ConfigError(['the store config must be an object (export default { ... })']);
  }

  const siteUrl = String(raw.siteUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(siteUrl)) {
    errors.push('siteUrl must be an https origin without a path, e.g. "https://shop.example.com"');
  }
  const brand = String(raw.brand ?? '').trim();
  if (!brand) {
    errors.push('brand is required (the public store name)');
  }

  const currency = isObject(raw.currency) ? raw.currency : {};
  if (!/^[A-Z]{3}$/.test(String(currency.code ?? ''))) {
    errors.push('currency.code must be an ISO 4217 code such as "EUR" or "HUF"');
  }
  if (!Number.isInteger(currency.minorUnit) || currency.minorUnit < 0 || currency.minorUnit > 4) {
    errors.push('currency.minorUnit must be the number of decimals WooCommerce uses for prices (0–4, e.g. 2 for EUR, 0 for HUF)');
  }

  if (raw.country !== undefined && !/^[A-Z]{2}$/.test(String(raw.country))) {
    errors.push('country must be an ISO 3166-1 alpha-2 code such as "HU"');
  }
  const languages = raw.languages ?? ['en'];
  if (!Array.isArray(languages) || !languages.length || languages.some((l) => typeof l !== 'string')) {
    errors.push('languages must be a non-empty array of language codes, e.g. ["hu", "en"]');
  }
  if (raw.updated !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(raw.updated))) {
    errors.push('updated must be a date in YYYY-MM-DD form');
  }

  let allowedOrigins = raw.allowedOrigins;
  if (allowedOrigins === undefined && !errors.some((e) => e.startsWith('siteUrl'))) {
    allowedOrigins = [siteUrl, wwwVariant(siteUrl)];
  }
  if (allowedOrigins !== undefined && (!Array.isArray(allowedOrigins) || allowedOrigins.some((o) => !/^https?:\/\/[^/]+$/.test(String(o))))) {
    errors.push('allowedOrigins must be an array of origins (scheme + host, no path)');
  }

  const catalog = isObject(raw.catalog) ? raw.catalog : {};
  const excludeCategoryIds = catalog.excludeCategoryIds ?? [];
  if (!Array.isArray(excludeCategoryIds) || excludeCategoryIds.some((id) => !Number.isInteger(id))) {
    errors.push('catalog.excludeCategoryIds must be an array of category IDs');
  }
  const source = catalog.source ?? 'feed';
  if (!SOURCES.includes(source)) {
    errors.push(`catalog.source must be one of: ${SOURCES.join(', ')}`);
  }
  const orderby = catalog.orderby ?? DEFAULT_ORDERBY[source] ?? DEFAULT_ORDERBY.feed;
  if (!Array.isArray(orderby) || !orderby.length || orderby.some((o) => !SORT_FIELDS.includes(o))) {
    errors.push(`catalog.orderby must be a non-empty subset of: ${SORT_FIELDS.join(', ')}`);
  } else if (source === 'feed' && orderby.includes('popularity')) {
    errors.push("catalog.orderby: 'popularity' needs sales data, which a product feed does not carry (use date, price, title, or source 'store-api')");
  }
  const feed = isObject(catalog.feed) ? catalog.feed : {};
  const feedUrl = String(feed.url ?? '').trim();
  if (source === 'feed' && !/^https:\/\/[^\s/]+\/\S*$/i.test(feedUrl)) {
    errors.push("catalog.feed.url is required for catalog.source 'feed': the https URL of the store's Google or Meta product feed (RSS / Atom XML), e.g. \"https://shop.example.com/wp-content/uploads/feeds/facebook.xml\". Use source 'store-api' without a feed, or 'live' for the 3.x behaviour.");
  }
  const mirror = isObject(catalog.mirror) ? catalog.mirror : {};
  if (catalog.mirror !== undefined && !isObject(catalog.mirror)) {
    errors.push('catalog.mirror must be an object, e.g. { syncMinutes: 30 }');
  }
  if (mirror.enabled !== undefined) {
    errors.push("catalog.mirror.enabled was replaced by catalog.source ('feed', 'store-api' or 'live')");
  }
  const syncMinutes = mirror.syncMinutes ?? 30;
  if (!MIRROR_SYNC_MINUTES.includes(syncMinutes)) {
    errors.push(`catalog.mirror.syncMinutes must be one of: ${MIRROR_SYNC_MINUTES.join(', ')}`);
  }
  // A feed is typically regenerated once or twice a day: its copy may be up to a day old by design.
  const maxAgeMinutes = mirror.maxAgeMinutes ?? (source === 'feed' ? 2160 : Math.max(180, syncMinutes * 3));
  if (!Number.isInteger(maxAgeMinutes) || maxAgeMinutes < syncMinutes * 2 || maxAgeMinutes > 10080) {
    errors.push('catalog.mirror.maxAgeMinutes must be an integer between 2 × syncMinutes and 10080 (one week)');
  }
  const pageSize = mirror.pageSize ?? 100;
  if (!Number.isInteger(pageSize) || pageSize < 10 || pageSize > 100) {
    errors.push('catalog.mirror.pageSize must be an integer between 10 and 100 (the Store API maximum)');
  }
  const maxShrinkPercent = mirror.maxShrinkPercent ?? 50;
  if (!Number.isInteger(maxShrinkPercent) || maxShrinkPercent < 1 || maxShrinkPercent > 100) {
    errors.push('catalog.mirror.maxShrinkPercent must be an integer between 1 and 100');
  }
  const binding = mirror.binding ?? 'CATALOG_DB';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(binding))) {
    errors.push('catalog.mirror.binding must be the D1 binding name from wrangler.toml, e.g. "CATALOG_DB"');
  }
  const semantic = isObject(catalog.semantic) ? catalog.semantic : {};
  if (semantic.enabled === true && source === 'live') {
    errors.push("catalog.semantic needs a catalog copy (catalog.source 'feed' or 'store-api')");
  }
  for (const key of ['aiBinding', 'indexBinding']) {
    if (semantic[key] !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(semantic[key]))) {
      errors.push(`catalog.semantic.${key} must be a binding name from wrangler.toml`);
    }
  }
  const perSync = semantic.perSync ?? 500;
  if (!Number.isInteger(perSync) || perSync < 10 || perSync > 5000) {
    errors.push('catalog.semantic.perSync must be an integer between 10 and 5000');
  }
  // UCP catalog (search + lookup) is served from the catalog copy; off in live mode (no variants there).
  const ucp = raw.ucp === undefined ? {} : raw.ucp;
  if (!isObject(ucp)) {
    errors.push('ucp must be an object, e.g. { enabled: true }');
  } else if (ucp.enabled === true && source === 'live') {
    errors.push("ucp needs a catalog copy (catalog.source 'feed' or 'store-api'): UCP products carry variants, which live mode does not read");
  } else if (ucp.manifest !== undefined || ucp.capabilities !== undefined) {
    errors.push('ucp: the 3.0 manifest options are gone; UCP is now generated from the catalog copy. Use ucp: { enabled: true | false }.');
  }

  if (raw.storeInfo !== undefined && (!isObject(raw.storeInfo) || !Object.keys(raw.storeInfo).length)) {
    errors.push('storeInfo must be a non-empty object of topics (or be left out to disable get_store_info)');
  }
  const documents = isObject(raw.documents) ? raw.documents : {};
  for (const key of ['llmsTxt', 'llmsFullTxt']) {
    if (documents[key] !== undefined && !isDocument(documents[key])) {
      errors.push(`documents.${key} must be a string or a function returning a string`);
    }
  }
  if (raw.securityTxt !== undefined) {
    const s = raw.securityTxt;
    if (!isObject(s) || !/^(mailto:|https:\/\/|tel:)/.test(String(s.contact ?? ''))) {
      errors.push('securityTxt.contact must start with mailto:, https:// or tel:');
    }
    if (isObject(s) && !Number.isFinite(Date.parse(String(s.expires ?? '')))) {
      errors.push('securityTxt.expires must be an ISO 8601 date-time');
    }
  }
  if (errors.length) {
    throw new ConfigError(errors);
  }

  const server = isObject(raw.server) ? raw.server : {};
  return Object.freeze({
    siteUrl,
    brand,
    currency: { code: currency.code, minorUnit: currency.minorUnit },
    country: raw.country ?? null,
    languages,
    updated: raw.updated ?? null,
    allowedOrigins: new Set(allowedOrigins),
    server: {
      name: server.name ?? `${slugify(brand) || 'store'}-catalog-mcp`,
      userAgent: server.userAgent ?? `mcp-edge-woocommerce/${VERSION}`,
      instructions: server.instructions ?? null,
    },
    catalog: {
      description: catalog.description ?? 'products',
      excludeCategoryIds,
      hideUnpurchasable: catalog.hideUnpurchasable !== false,
      orderby,
      restRoute: catalog.restRoute === true,
      source,
      feedUrl: source === 'feed' ? feedUrl : null,
      // How tool and discovery texts describe the data (never "live" for a copy).
      copyNote: source === 'feed' ? "a copy of the store's product feed" : source === 'store-api' ? `synchronized with the store every ${syncMinutes} minutes` : null,
      // enabled: the tools read a D1 copy of the catalog that a scheduled sync refreshes; agent requests
      // never reach the store.
      mirror: Object.freeze({ enabled: source !== 'live', binding, syncMinutes, maxAgeMinutes, pageSize, maxShrinkPercent }),
    },
    examples: isObject(raw.examples) ? raw.examples : {},
    tools: isObject(raw.tools) ? raw.tools : {},
    storeInfo: raw.storeInfo ?? null,
    storeInfoAlwaysInclude: raw.storeInfoAlwaysInclude ?? 'company',
    documents,
    securityTxt: raw.securityTxt ?? null,
    // The A2A well-known path is only served on request: this card is a custom discovery document, not an A2A agent.
    agentCard: isObject(raw.agentCard) && raw.agentCard.enabled === true ? raw.agentCard : null,
    discovery: isObject(raw.discovery) ? raw.discovery : {},
    analytics: { log: raw.analytics?.log !== false, logQueries: raw.analytics?.logQueries === true },
    semantic: Object.freeze({
      enabled: semantic.enabled === true && source !== 'live',
      aiBinding: semantic.aiBinding ?? 'AI',
      indexBinding: semantic.indexBinding ?? 'CATALOG_VECTORS',
      model: semantic.model ?? '@cf/baai/bge-m3',
      perSync,
    }),
    ucp: Object.freeze({ enabled: isObject(ucp) && source !== 'live' && ucp.enabled !== false }),
  });
}
