/**
 * The static discovery documents, built once from the config:
 *   /llms.txt, /llms-full.txt          – free text from the config (string or function)
 *   /.well-known/security.txt          – RFC 9116
 *   /.well-known/ucp                   – Universal Commerce Protocol manifest
 *   /.well-known/agent-card.json       – agent discovery card pointing at the MCP endpoint
 *   /.well-known/mcp.json              – MCP server metadata (also returned by GET /mcp)
 * A document whose config section is missing is not served; that path then passes through to the origin.
 */
import { VERSION } from './version.mjs';

export const MCP_SPEC_VERSION = '2025-03-26';
const UCP_VERSION = '2026-01-11';
const UCP_SPEC = `https://ucp.dev/${UCP_VERSION}/specification/overview/`;

const TEXT = 'text/plain; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';

function render(doc, context) {
  return typeof doc === 'function' ? String(doc(context)) : doc;
}

export function buildDocuments(cfg, tools) {
  const site = cfg.siteUrl;
  const context = { siteUrl: site, brand: cfg.brand, updated: cfg.updated, version: VERSION };
  const routes = new Map();
  const has = { llms: cfg.documents.llmsTxt !== undefined, llmsFull: cfg.documents.llmsFullTxt !== undefined, ucp: Boolean(cfg.ucp) };

  if (has.llms) {
    routes.set('/llms.txt', { body: render(cfg.documents.llmsTxt, context), contentType: TEXT });
  }
  if (has.llmsFull) {
    routes.set('/llms-full.txt', { body: render(cfg.documents.llmsFullTxt, context), contentType: TEXT });
  }

  if (cfg.securityTxt) {
    const s = cfg.securityTxt;
    const lines = [`Contact: ${s.contact}`, `Expires: ${new Date(s.expires).toISOString()}`];
    if (s.preferredLanguages?.length) {
      lines.push(`Preferred-Languages: ${s.preferredLanguages.join(', ')}`);
    }
    lines.push(`Canonical: ${site}/.well-known/security.txt`);
    routes.set('/.well-known/security.txt', { body: `${lines.join('\n')}\n`, contentType: TEXT });
  }

  if (cfg.ucp) {
    const storeApi = `${site}/wp-json/wc/store/v1`;
    const manifest = {
      ucp: {
        version: UCP_VERSION,
        services: {
          'dev.ucp.shopping': {
            version: UCP_VERSION,
            spec: UCP_SPEC,
            mcp: { endpoint: `${site}/mcp`, schema: `${site}/.well-known/mcp.json`, transport: 'streamable-http', auth: 'none', mode: 'read-only' },
            rest: {
              endpoint: storeApi,
              schema: `${storeApi}/`,
              catalog_products: `${storeApi}/products`,
              catalog_categories: `${storeApi}/products/categories`,
              auth: 'none',
              mode: 'read-only',
            },
          },
        },
        capabilities: ['dev.ucp.shopping.catalog.search', 'dev.ucp.shopping.catalog.lookup'].map((name) => ({ name, version: UCP_VERSION, spec: UCP_SPEC, schema: `${site}/.well-known/mcp.json` })),
      },
      merchant: cfg.ucp.merchant,
    };
    routes.set('/.well-known/ucp', { body: JSON.stringify(manifest, null, 2), contentType: JSON_TYPE });
  }

  const ac = cfg.agentCard;
  const toolNames = tools.map((t) => t.name);
  const defaultSkills = [
    { id: 'product-search', name: 'Live Catalog Search (MCP)', description: `Search the live ${cfg.brand} catalog by keyword, category, price range and stock via MCP tool 'search_products'.`, tags: ['ecommerce', 'catalog', 'search'] },
    { id: 'category-browse', name: 'Browse Categories (MCP)', description: "List active categories with live product counts via MCP tool 'list_categories'.", tags: ['categories', 'catalog'] },
  ];
  if (toolNames.includes('get_store_info')) {
    defaultSkills.push({ id: 'store-info', name: 'Store Information (MCP)', description: "Retrieve verified store, shipping, payment and returns information via MCP tool 'get_store_info'.", tags: ['store', 'shipping', 'faq'] });
  }
  const agentCard = {
    name: ac.name ?? `${cfg.brand} Catalog Discovery`,
    description: ac.description ?? `Read-only discovery card for ${cfg.brand}. Connect via the Model Context Protocol (MCP) endpoint at /mcp to search the live catalog with prices in ${cfg.currency.code} and stock.`,
    url: `${site}/mcp`,
    protocol: 'mcp',
    mcpEndpoint: `${site}/mcp`,
    version: VERSION,
    documentationUrl: has.llms ? `${site}/llms.txt` : `${site}/.well-known/mcp.json`,
    provider: { organization: ac.organization ?? cfg.brand, url: site },
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    authentication: { schemes: ['none'] },
    skills: ac.skills ?? defaultSkills,
    links: {
      ...(has.llms ? { llms_txt: `${site}/llms.txt` } : {}),
      ...(has.llmsFull ? { llms_full_txt: `${site}/llms-full.txt` } : {}),
      mcp_discovery: `${site}/.well-known/mcp.json`,
      ...(has.ucp ? { ucp_manifest: `${site}/.well-known/ucp` } : {}),
      ...(ac.links ?? {}),
    },
  };
  routes.set('/.well-known/agent-card.json', { body: JSON.stringify(agentCard, null, 2), contentType: JSON_TYPE });

  const discovery = {
    mcpVersion: MCP_SPEC_VERSION,
    name: cfg.server.name,
    version: VERSION,
    description: cfg.discovery.description ?? `Read-only Model Context Protocol (MCP) server for searching the live ${cfg.brand} catalog and store information.`,
    transport: { type: 'streamable-http', endpoint: `${site}/mcp` },
    authentication: { type: 'none' },
    capabilities: { tools: true, resources: false, prompts: false },
    tools: tools.map((t) => ({ name: t.name, description: t.description })),
    documentation: has.llms ? `${site}/llms.txt` : `${site}/.well-known/mcp.json`,
  };
  const discoveryBody = JSON.stringify(discovery, null, 2);
  routes.set('/.well-known/mcp.json', { body: discoveryBody, contentType: JSON_TYPE });

  return { routes, discoveryBody };
}
