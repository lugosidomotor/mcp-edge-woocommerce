/**
 * The static discovery documents, built once from the config:
 *   /llms.txt, /llms-full.txt          – free text from the config (string or function)
 *   /.well-known/security.txt          – RFC 9116
 *   /.well-known/mcp.json              – MCP server metadata (informal, widely read by agents)
 *   /.well-known/agent-card.json       – opt-in custom discovery card (NOT an A2A agent card)
 * A document whose config section is missing is not served; that path then passes through to the origin.
 *
 * What these documents claim must match what the server does. The UCP manifest of earlier versions was
 * removed because the UCP catalog tools are not implemented.
 */
import { CAP_LOOKUP, CAP_SEARCH, ucpProfile } from './ucp.mjs';
import { SUPPORTED_VERSIONS } from './mcp.mjs';
import { VERSION } from './version.mjs';

export const MCP_SPEC_VERSION = SUPPORTED_VERSIONS[0];

const TEXT = 'text/plain; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';

function render(doc, context) {
  return typeof doc === 'function' ? String(doc(context)) : doc;
}

export function buildDocuments(cfg, tools) {
  const site = cfg.siteUrl;
  const context = { siteUrl: site, brand: cfg.brand, updated: cfg.updated, version: VERSION };
  const routes = new Map();
  const has = { llms: cfg.documents.llmsTxt !== undefined, llmsFull: cfg.documents.llmsFullTxt !== undefined };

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

  // With the catalog mirror the data is a copy refreshed on a schedule: never call it "live".
  const mirrored = cfg.catalog.mirror.enabled;
  const live = mirrored ? '' : 'live ';
  const freshness = mirrored ? ` (${cfg.catalog.copyNote})` : '';
  const discovery = {
    mcpVersion: MCP_SPEC_VERSION,
    protocolVersions: SUPPORTED_VERSIONS,
    name: cfg.server.name,
    version: VERSION,
    description: cfg.discovery.description ?? `Read-only Model Context Protocol (MCP) server for searching the ${live}${cfg.brand} catalog${freshness} and store information.`,
    transport: { type: 'streamable-http', endpoint: `${site}/mcp`, responses: 'application/json', sessions: false },
    authentication: { type: 'none' },
    capabilities: { tools: true, resources: false, prompts: false },
    tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, readOnly: true })),
    documentation: has.llms ? `${site}/llms.txt` : `${site}/.well-known/mcp.json`,
  };
  if (cfg.ucp.enabled) {
    discovery.ucp = { profile: `${site}/.well-known/ucp`, endpoint: `${site}/ucp/mcp`, capabilities: [CAP_SEARCH, CAP_LOOKUP] };
    routes.set('/.well-known/ucp', { body: JSON.stringify(ucpProfile(cfg), null, 2), contentType: JSON_TYPE });
  }
  routes.set('/.well-known/mcp.json', { body: JSON.stringify(discovery, null, 2), contentType: JSON_TYPE });

  const ac = cfg.agentCard;
  if (ac) {
    const toolNames = tools.map((t) => t.name);
    const defaultSkills = [
      {
        id: 'product-search',
        name: mirrored ? 'Catalog Search (MCP)' : 'Live Catalog Search (MCP)',
        description: `Search the ${live}${cfg.brand} catalog${freshness} by keyword, category, price range and stock via MCP tool 'search_products'.`,
        tags: ['ecommerce', 'catalog', 'search'],
      },
      { id: 'category-browse', name: 'Browse Categories (MCP)', description: `List active categories with ${live}product counts via MCP tool 'list_categories'.`, tags: ['categories', 'catalog'] },
    ];
    if (toolNames.includes('get_store_info')) {
      defaultSkills.push({ id: 'store-info', name: 'Store Information (MCP)', description: "Retrieve verified store, shipping, payment and returns information via MCP tool 'get_store_info'.", tags: ['store', 'shipping', 'faq'] });
    }
    const agentCard = {
      name: ac.name ?? `${cfg.brand} Catalog Discovery`,
      description:
        ac.description ??
        `Read-only discovery card for ${cfg.brand}. Connect via the Model Context Protocol (MCP) endpoint at /mcp to search the ${live}catalog${freshness} with prices in ${cfg.currency.code} and stock.`,
      notice: 'Custom discovery card for an MCP server. This is not an A2A (Agent2Agent) agent and exposes no A2A interface.',
      url: `${site}/mcp`,
      protocol: 'mcp',
      mcpEndpoint: `${site}/mcp`,
      version: VERSION,
      documentationUrl: has.llms ? `${site}/llms.txt` : `${site}/.well-known/mcp.json`,
      provider: { organization: ac.organization ?? cfg.brand, url: site },
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      authentication: { schemes: ['none'] },
      skills: ac.skills ?? defaultSkills,
      links: {
        ...(has.llms ? { llms_txt: `${site}/llms.txt` } : {}),
        ...(has.llmsFull ? { llms_full_txt: `${site}/llms-full.txt` } : {}),
        mcp_discovery: `${site}/.well-known/mcp.json`,
        ...(ac.links ?? {}),
      },
    };
    routes.set('/.well-known/agent-card.json', { body: JSON.stringify(agentCard, null, 2), contentType: JSON_TYPE });
  }

  return { routes };
}
