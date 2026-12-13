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

    // Where the tools read the catalog. Default: 'feed'.
    //  - 'feed':      a copy in Cloudflare D1, built from your product feed (below). Agent traffic never reaches
    //                 the store; the sync reads a static file and asks the Store API for the category tree only.
    //  - 'store-api': a copy in D1, built by crawling the Store API on a schedule (no feed needed; more load).
    //  - 'live':      no copy: every uncached tool call reads the Store API (the 3.x behaviour).
    source: 'feed',
    // Your Google Merchant Center or Meta catalog feed (RSS / Atom with the g: namespace). g:id and
    // g:item_group_id must be the WooCommerce product / variation IDs, as most WooCommerce feed plugins emit them.
    feed: { url: 'https://shop.example.com/wp-content/uploads/xml-feeds/facebook.xml' },
    // The D1 copy (sources 'feed' and 'store-api'). Every field is optional.
    mirror: {
      // D1 binding name in wrangler.toml.
      binding: 'CATALOG_DB',
      // How often the sync runs (cron, see `npm run routes`). For a feed: how often it checks for a new build
      // (one 8 KB request); the full feed is only downloaded when it has changed.
      syncMinutes: 30,
      // Data older than this is not served (tools answer "temporarily unavailable"). Default: 2160 (36 h) for
      // a feed (feeds are typically rebuilt once or twice a day), max(180, 3 × syncMinutes) for a crawl.
      // maxAgeMinutes: 2160,
      // A catalog that shrinks by more than this is only applied when the next sync confirms it.
      // maxShrinkPercent: 50,
      // Store API crawl only: products per request (10–100).
      // pageSize: 100,
    },
    // Search by meaning (optional): Workers AI embeddings in a Vectorize index. Needs the [ai] and [[vectorize]]
    // bindings `npm run routes` prints. Only changed products are embedded, at most perSync per run.
    // semantic: { enabled: true, aiBinding: 'AI', indexBinding: 'CATALOG_VECTORS', model: '@cf/baai/bge-m3', perSync: 500 },
    // Sort fields offered to agents. Default: feed → date, price, title (a feed has no sales data);
    // store-api → popularity, date, title, price; live → popularity, date, title (price sorting is opt-in in
    // live mode: on some stores an uncached price-sorted Store API query runs for a minute or more).
    // orderby: ['date', 'price', 'title'],
    // Call the Store API as "/?rest_route=/wc/store/v1/…" instead of "/wp-json/wc/store/v1/…". Only needed if
    // you observe the Worker's own requests being counted by an edge rate limit on /wp-json/wc/store/.
    restRoute: false,
  },

  // UCP catalog (search + lookup) at /ucp/mcp, profile at /.well-known/ucp. On by default with a catalog copy.
  ucp: { enabled: true },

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
- [Read-only MCP endpoint](${siteUrl}/mcp) (POST, JSON-RPC 2.0): products, prices and stock from our product feed
`,
    llmsFullTxt: ({ siteUrl, brand, updated }) => `# ${brand} – AI handbook

Last updated: ${updated}
Website: ${siteUrl}

## Catalog (MCP)
POST ${siteUrl}/mcp (JSON-RPC 2.0, Streamable HTTP). Tools: search_products, get_product_details,
list_categories, get_store_info. Products, prices and stock come from our product feed (rebuilt daily);
every answer carries data_as_of. The final price and availability are shown at checkout.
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
