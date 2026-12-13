/**
 * Store configuration: validation and defaults.
 *
 * Everything store-specific (brand, legal data, addresses, the llms.txt texts, the store-info answers)
 * lives in `store.config.mjs`, which is not committed. `store.config.example.mjs` documents every field.
 * A config error is thrown at startup, so a broken config fails the deploy instead of serving junk.
 */
import { VERSION } from './version.mjs';

export const SORT_FIELDS = ['popularity', 'date', 'title', 'price'];
// Price sorting is opt-in: on some stores an uncached price-sorted Store API query runs for a minute or
// more, and aborting it at the edge does not stop it at the origin.
export const DEFAULT_ORDERBY = ['popularity', 'date', 'title'];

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
  const orderby = catalog.orderby ?? DEFAULT_ORDERBY;
  if (!Array.isArray(orderby) || !orderby.length || orderby.some((o) => !SORT_FIELDS.includes(o))) {
    errors.push(`catalog.orderby must be a non-empty subset of: ${SORT_FIELDS.join(', ')}`);
  }
  if (raw.ucp !== undefined) {
    errors.push('ucp: the /.well-known/ucp manifest was removed in 3.1 – it advertised UCP catalog capabilities this server does not implement. Delete the ucp section.');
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
  });
}
