/**
 * Example store config. Copy it to store.config.mjs (git-ignored) and describe your own store:
 *
 *   cp store.config.example.mjs store.config.mjs
 *
 * Only siteUrl, brand and currency are required. Leave a section out and the matching document or
 * tool is simply not served (e.g. no storeInfo → no get_store_info tool; no ucp → no /.well-known/ucp).
 * Everything here is public: it is served to anyone who asks. Do not put secrets in it.
 */

const SITE = 'https://shop.example.com';
const UPDATED = '2026-12-13';

export default {
  // The shop's public origin (https, no trailing slash, no path).
  siteUrl: SITE,
  brand: 'Example Living',
  // ISO code and the number of decimals WooCommerce uses for prices (Settings → General).
  currency: { code: 'EUR', minorUnit: 2 },
  country: 'DE',
  languages: ['en', 'de'],
  updated: UPDATED,

  // Browser origins allowed to POST to /mcp (WebMCP, in-page agents). Default: siteUrl and its www variant.
  // allowedOrigins: ['https://shop.example.com', 'https://www.shop.example.com'],

  server: {
    // MCP serverInfo.name. Default: "<brand-slug>-catalog-mcp".
    name: 'example-living-catalog-mcp',
    // User-Agent of the Worker's Store API requests. Default: "mcp-edge-woocommerce/<version>".
    // userAgent: 'ExampleLiving-MCP/3.0',
    // instructions: 'Text returned by MCP initialize.',
  },

  catalog: {
    // Used in tool descriptions: "List active Example Living <description> categories ..."
    description: 'furniture and home decor',
    // Category IDs never listed by list_categories (e.g. "Uncategorized").
    excludeCategoryIds: [15],
    // Leave out products that cannot be bought online (price 0, catalogue-only). Default: true.
    hideUnpurchasable: true,
    // Sort fields offered to agents. Default: popularity, date, title. Add 'price' only after measuring an
    // uncached price-sorted Store API query on your store (off-peak, one request): on some stores it runs for
    // a minute or more, and aborting it at the edge does not stop it at the origin.
    orderby: ['popularity', 'date', 'title'],
    // Call the Store API as "/?rest_route=/wc/store/v1/…" instead of "/wp-json/wc/store/v1/…". Only needed if
    // you observe the Worker's own requests being counted by an edge rate limit on /wp-json/wc/store/.
    restRoute: false,
  },

  // One JSON log line per tool call (Workers Logs). Search texts only with logQueries. No IPs are logged.
  analytics: { log: true, logQueries: false },

  // Examples shown in the tool parameter descriptions; they help models phrase good queries.
  examples: {
    queryLanguage: 'English or German',
    searchQueries: ['sofa', 'oak table', 'Nordic'],
    categorySlugs: ['sofas', 'tables', 'lighting'],
    categorySearch: ['chair', 'bed'],
    productId: 1234,
    productSlug: 'nordic-oak-dining-table',
  },

  // Optional per-tool description overrides:
  // tools: { search_products: { description: '...' } },

  // Answers of the get_store_info tool. Each key is a topic; "company" is always included.
  storeInfo: {
    company: {
      brand: 'Example Living',
      legal_name: 'Example Living GmbH',
      email: 'hello@example.com',
      website: SITE,
    },
    showroom: {
      address: 'Musterstraße 1, 10115 Berlin, Germany',
      appointment_only: false,
      opening_hours: 'Mon–Fri 10:00–18:00',
    },
    shipping: {
      coverage: 'Germany and Austria',
      free_shipping_threshold: 500,
      typical_delivery: '3–5 business days',
    },
    payment: {
      methods: ['Card', 'PayPal', 'Bank transfer'],
    },
    returns: {
      withdrawal_days: 14,
      terms_url: `${SITE}/terms/`,
    },
  },
  storeInfoDescription: 'Get verified Example Living store information: showroom, shipping, payment and returns.',

  // Free-text documents. A string, or a function receiving { siteUrl, brand, updated, version }.
  documents: {
    llmsTxt: ({ siteUrl, brand }) => `# ${brand} (${new URL(siteUrl).hostname})

> Scandinavian-style furniture and home decor, shipped across Germany and Austria.

## Key pages
- [Shop](${siteUrl}/shop/): all products
- [FAQ](${siteUrl}/faq/): shipping, payment, returns
- [Contact](${siteUrl}/contact/)

## Machine interfaces
- [MCP server metadata](${siteUrl}/.well-known/mcp.json)
- [Live read-only MCP endpoint](${siteUrl}/mcp) (POST, JSON-RPC 2.0)
`,
    llmsFullTxt: ({ siteUrl, brand, updated }) => `# ${brand} – AI handbook

Last updated: ${updated}
Website: ${siteUrl}

## Live catalog (MCP)
POST ${siteUrl}/mcp (JSON-RPC 2.0, Streamable HTTP). Tools: search_products, get_product_details,
list_categories, get_store_info.
`,
  },

  // RFC 9116 security.txt. Remember to move "expires" forward before it passes.
  securityTxt: {
    contact: 'mailto:security@example.com',
    expires: '2027-12-31T23:59:59Z',
    preferredLanguages: ['en', 'de'],
  },

  // Optional custom discovery card at /.well-known/agent-card.json. Off by default: that path belongs to
  // the A2A protocol and this server is not an A2A agent. Set enabled: true only if you want it anyway.
  agentCard: {
    enabled: false,
    organization: 'Example Living GmbH',
    links: { faq: `${SITE}/faq/`, contact: `${SITE}/contact/` },
  },
};
