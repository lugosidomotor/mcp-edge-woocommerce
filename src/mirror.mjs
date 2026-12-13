/**
 * The catalog mirror: a copy of the store's public catalog in Cloudflare D1.
 *
 * The scheduled sync (src/sync.mjs) writes these tables from the product feed (src/feed.mjs) or from a
 * Store API crawl, and publishes every snapshot atomically (staging tables, then one D1 transaction). The
 * MCP and UCP tools only read them, so agent traffic never reaches the store.
 *
 * Every answer carries `data_as_of`: when the published data was produced (the feed's lastBuildDate, or the
 * end of a Store API crawl). A copy older than `catalog.mirror.maxAgeMinutes` is not served.
 *
 * Matching:
 *  - Every product has at least one row in product_variants (a simple product has one, with its own ID).
 *    Keyword, price, stock, sale, SKU and attribute filters are checked on ONE variant together: "blue sofa
 *    on sale under 160,000, in stock" matches only if one variant is all of that.
 *  - Keywords: every word must occur in the product name / brand or in that variant's title, attributes or
 *    SKU / GTIN, case-, accent- and dash-insensitive. Without an explicit sort, products whose own name
 *    matches come first.
 *  - category: the category and all of its descendants; price: overlap with the variant's price;
 *    visibility: searches see "search"-visible products, browsing "catalog"-visible ones.
 */
import { UpstreamError } from './store-api.mjs';

export const SCHEMA_VERSION = '3';

const PRODUCT_DDL = `(
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL,
  skus TEXT NOT NULL,
  offer_ids TEXT NOT NULL,
  base_text TEXT NOT NULL,
  name_sort TEXT NOT NULL,
  category_ids TEXT NOT NULL,
  google_category TEXT,
  price_min INTEGER,
  price_max INTEGER,
  on_sale INTEGER NOT NULL,
  stock_status TEXT NOT NULL,
  purchasable INTEGER NOT NULL,
  in_catalog INTEGER NOT NULL,
  in_search INTEGER NOT NULL,
  popularity_rank INTEGER,
  date_rank INTEGER,
  embed_text TEXT NOT NULL,
  embed_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  hash TEXT NOT NULL`;
const VARIANT_DDL = `(
  product_id INTEGER NOT NULL,
  variant_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  color TEXT NOT NULL,
  size TEXT NOT NULL,
  material TEXT NOT NULL,
  attrs TEXT NOT NULL,
  price_min INTEGER,
  price_max INTEGER,
  regular INTEGER,
  on_sale INTEGER NOT NULL,
  stock_status TEXT NOT NULL,
  sku TEXT,
  codes TEXT NOT NULL,
  url TEXT,
  image TEXT,
  position INTEGER NOT NULL,
  PRIMARY KEY (product_id, variant_id)
)`;
const CATEGORY_DDL = `(
  id INTEGER PRIMARY KEY,
  parent INTEGER NOT NULL,
  slug TEXT NOT NULL,
  name_sort TEXT NOT NULL,
  search_text TEXT NOT NULL,
  count INTEGER NOT NULL,
  item TEXT NOT NULL
)`;

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS products ${PRODUCT_DDL}\n)`,
  'CREATE INDEX IF NOT EXISTS products_slug ON products (slug)',
  'CREATE TABLE IF NOT EXISTS product_details (id INTEGER PRIMARY KEY, detail TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS product_variants ${VARIANT_DDL} WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS product_variants_id ON product_variants (variant_id)',
  `CREATE TABLE IF NOT EXISTS categories ${CATEGORY_DDL}`,
  'CREATE TABLE IF NOT EXISTS price_history (product_id INTEGER NOT NULL, variant_id INTEGER NOT NULL, old_price INTEGER NOT NULL, new_price INTEGER NOT NULL, changed_at INTEGER NOT NULL)',
  // first_seen_at is NULL for the products of the very first copy (the baseline, not "new").
  'CREATE TABLE IF NOT EXISTS product_history (product_id INTEGER PRIMARY KEY, first_seen_at INTEGER)',
  'CREATE INDEX IF NOT EXISTS price_history_at ON price_history (changed_at)',
  'CREATE TABLE IF NOT EXISTS embeddings (product_id INTEGER PRIMARY KEY, text_hash TEXT NOT NULL, embedded_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT)',
  // Staging: a sync writes here first; publishing copies into the live tables in one transaction.
  `CREATE TABLE IF NOT EXISTS stage_products ${PRODUCT_DDL}\n)`,
  'CREATE TABLE IF NOT EXISTS stage_details (id INTEGER PRIMARY KEY, detail TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS stage_variants ${VARIANT_DDL} WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS stage_categories ${CATEGORY_DDL}`,
];

// Derived from the store: dropped and rebuilt by the next sync when the schema changes.
const DERIVED_TABLES = ['products', 'product_details', 'product_variants', 'categories', 'stage_products', 'stage_details', 'stage_variants', 'stage_categories'];
// Accumulated over time (price history, first appearance, what the vector index holds, sync bookkeeping):
// kept across schema versions and only ever changed additively.
const KEPT_META_RESET = ['data_as_of', 'products', 'categories_hash', 'pending_shrink', 'feed_build', 'feed_etag', 'feed_last_modified', 'next_price_change_at'];

export const PRODUCT_COLUMNS = ['id', 'slug', 'skus', 'offer_ids', 'base_text', 'name_sort', 'category_ids', 'google_category', 'price_min', 'price_max', 'on_sale', 'stock_status', 'purchasable', 'in_catalog', 'in_search', 'popularity_rank', 'date_rank', 'embed_text', 'embed_hash', 'summary', 'hash'];
export const VARIANT_COLUMNS = ['product_id', 'variant_id', 'title', 'text', 'color', 'size', 'material', 'attrs', 'price_min', 'price_max', 'regular', 'on_sale', 'stock_status', 'sku', 'codes', 'url', 'image', 'position'];
export const DETAIL_COLUMNS = ['id', 'detail'];
export const CATEGORY_COLUMNS = ['id', 'parent', 'slug', 'name_sort', 'search_text', 'count', 'item'];

/**
 * Brings the database to SCHEMA_VERSION without losing history: derived tables are dropped and rebuilt by
 * the next sync (the tools answer "not ready" until then), accumulated tables are kept and migrated
 * additively. Returns true when anything changed.
 *
 * Versions: 1 = 4.0.0, 2 = 4.1.0 (first_seen_at on products), 3 = 4.1.1 (product_history, variant codes).
 */
export async function ensureSchema(db) {
  let version = null;
  try {
    version = await db.prepare("SELECT value FROM sync_meta WHERE key = 'schema_version'").first('value');
  } catch {
    version = null; // no sync_meta yet
  }
  if (version === SCHEMA_VERSION) {
    return false;
  }
  const steps = [];
  if (version === '2') {
    // 4.1.0 kept first appearances on the products table: move them before that table is rebuilt.
    steps.push(db.prepare('CREATE TABLE IF NOT EXISTS product_history (product_id INTEGER PRIMARY KEY, first_seen_at INTEGER)'));
    steps.push(db.prepare('INSERT OR IGNORE INTO product_history (product_id, first_seen_at) SELECT id, first_seen_at FROM products'));
  }
  steps.push(...DERIVED_TABLES.map((t) => db.prepare(`DROP TABLE IF EXISTS ${t}`)));
  if (version === '1') {
    steps.push(db.prepare('DROP TABLE IF EXISTS sync_meta')); // 4.0.0 bookkeeping has other keys; nothing accumulated yet
  }
  steps.push(...SCHEMA.map((sql) => db.prepare(sql)));
  steps.push(db.prepare(`DELETE FROM sync_meta WHERE key IN (${KEPT_META_RESET.map((k) => `'${k}'`).join(', ')})`));
  steps.push(db.prepare("INSERT INTO sync_meta (key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(SCHEMA_VERSION));
  await db.batch(steps);
  return true;
}

/**
 * Case-, accent- and dash-insensitive form used for matching and sorting ("Kék Fotel – Új" → "kek fotel - uj").
 * WordPress texturizes "-" into "–" in some places and not in others, so all dashes compare equal.
 */
export function fold(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[‐-―−]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export const MAX_SEARCH_TERMS = 8;

/** The words of a search query, folded and de-duplicated (at most MAX_SEARCH_TERMS). */
export function searchTerms(query) {
  return [...new Set(fold(query).split(' ').filter(Boolean))].slice(0, MAX_SEARCH_TERMS);
}

const likePattern = (text) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const ORDER = {
  popularity: { desc: 'p.popularity_rank IS NULL, p.popularity_rank ASC, p.id DESC', asc: 'p.popularity_rank IS NULL, p.popularity_rank DESC, p.id ASC' },
  date: { desc: 'p.date_rank IS NULL, p.date_rank ASC, p.id DESC', asc: 'p.date_rank IS NOT NULL, p.date_rank DESC, p.id ASC' },
  title: { asc: 'p.name_sort ASC, p.id ASC', desc: 'p.name_sort DESC, p.id DESC' },
  price: { asc: 'p.price_min IS NULL, p.price_min ASC, p.id ASC', desc: 'p.price_max IS NULL, p.price_max DESC, p.id DESC' },
};

const META_SQL = "SELECT key, value FROM sync_meta WHERE key = 'data_as_of'";

/**
 * Upsert from one JSON array parameter: a single statement writes any number of rows.
 */
export function upsertSql(table, columns, key = 'id') {
  const values = columns.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  const updates = columns
    .filter((c) => !key.split(',').includes(c))
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  return `INSERT INTO ${table} (${columns.join(', ')}) SELECT ${values} FROM json_each(?1) WHERE true ON CONFLICT(${key}) DO UPDATE SET ${updates}`;
}

/** Plain insert from one JSON array parameter. */
export function insertSql(table, columns) {
  return `INSERT INTO ${table} (${columns.join(', ')}) SELECT ${columns.map((c) => `json_extract(value, '$.${c}')`).join(', ')} FROM json_each(?1)`;
}

const formatAge = (minutes) => (minutes < 120 ? `${Math.round(minutes)} minutes` : `${Math.round(minutes / 60)} hours`);

/**
 * Compiles search filters into SQL over `products AS p`. Variant-level conditions (keywords, price, stock,
 * sale, SKU / GTIN, colour / size / material) go into ONE EXISTS over product_variants AS v.
 * @returns {{ cte: string, where: string, variantCond: string, params: any[] }}
 */
export function compileFilter(f) {
  const params = [];
  const p = (v) => {
    params.push(v);
    return `?${params.length}`;
  };
  const where = [f.searchMode ? 'p.in_search = 1' : 'p.in_catalog = 1'];
  let cte = '';
  if (f.category) {
    const match = f.category.id !== undefined ? `id = ${p(f.category.id)}` : `slug = ${p(f.category.slug)}`;
    cte = `WITH RECURSIVE tree(id) AS (SELECT id FROM categories WHERE ${match} UNION SELECT c.id FROM categories AS c JOIN tree ON c.parent = tree.id) `;
    where.push('EXISTS (SELECT 1 FROM json_each(p.category_ids) AS pc WHERE pc.value IN (SELECT id FROM tree))');
  }
  if (f.categoryValues?.length) {
    // UCP filters.categories: a category name, slug or ID (any level, subcategories included), or a Google
    // product category ID; any of them matches.
    const names = p(JSON.stringify(f.categoryValues.map(fold)));
    const raw = p(JSON.stringify(f.categoryValues.map((v) => String(v).trim().toLowerCase())));
    cte = `WITH RECURSIVE tree(id) AS (SELECT id FROM categories WHERE name_sort IN (SELECT value FROM json_each(${names})) OR slug IN (SELECT value FROM json_each(${raw})) OR CAST(id AS TEXT) IN (SELECT value FROM json_each(${raw})) UNION SELECT c.id FROM categories AS c JOIN tree ON c.parent = tree.id) `;
    where.push(`(EXISTS (SELECT 1 FROM json_each(p.category_ids) AS pc WHERE pc.value IN (SELECT id FROM tree)) OR p.google_category IN (SELECT value FROM json_each(${raw})))`);
  }
  if (f.purchasableOnly) {
    where.push('p.purchasable = 1');
  }

  if (f.ids) {
    where.push(`p.id IN (SELECT value FROM json_each(${p(JSON.stringify(f.ids))}))`);
  }
  if (f.excludeId !== undefined) {
    where.push(`p.id != ${p(f.excludeId)}`);
  }
  if (f.categoryIds) {
    where.push(`EXISTS (SELECT 1 FROM json_each(p.category_ids) AS pc WHERE pc.value IN (SELECT value FROM json_each(${p(JSON.stringify(f.categoryIds))})))`);
  }
  const v = [];
  for (const term of f.terms ?? []) {
    const ph = p(likePattern(term));
    v.push(`(p.base_text LIKE ${ph} ESCAPE '\\' OR v.text LIKE ${ph} ESCAPE '\\')`);
  }
  if (f.minPrice !== undefined) {
    v.push(`v.price_max >= ${p(f.minPrice)}`);
  }
  if (f.maxPrice !== undefined) {
    v.push(`v.price_min <= ${p(f.maxPrice)}`);
  }
  if (f.inStockOnly) {
    v.push("v.stock_status = 'instock'");
  }
  if (f.onSale !== undefined) {
    v.push(`v.on_sale = ${p(f.onSale ? 1 : 0)}`);
  }
  if (f.skus) {
    v.push(`EXISTS (SELECT 1 FROM json_each(v.codes) AS c WHERE c.value IN (SELECT value FROM json_each(${p(JSON.stringify(f.skus))})))`);
  }
  for (const key of ['color', 'size', 'material']) {
    if (f[key]) {
      v.push(`v.${key} LIKE ${p(likePattern(fold(f[key])))} ESCAPE '\\'`);
    }
  }
  const variantCond = v.join(' AND ');
  if (variantCond) {
    where.push(`EXISTS (SELECT 1 FROM product_variants AS v WHERE v.product_id = p.id AND ${variantCond})`);
  }
  return { cte, where: where.join(' AND '), variantCond, params, p };
}

/**
 * Reads the mirror for the tools. The D1 binding comes from the request (`ctx.env[binding]`).
 */
export function createMirror(cfg, { now = () => Date.now() } = {}) {
  const { binding, maxAgeMinutes, syncMinutes } = cfg.catalog.mirror;
  const scale = 10 ** cfg.currency.minorUnit;
  const major = (minor) => (minor === null || minor === undefined ? null : Number((minor / scale).toFixed(cfg.currency.minorUnit)));

  function database(ctx) {
    const db = ctx?.env?.[binding];
    if (!db || typeof db.prepare !== 'function') {
      throw new UpstreamError(`the catalog database is not connected (D1 binding "${binding}" is missing)`, { code: 'mirror_unbound' });
    }
    return db;
  }

  const notReady = () =>
    new UpstreamError('the catalog copy is not ready yet (the first synchronization with the store has not finished)', { retryable: true, retryAfter: syncMinutes * 60, code: 'mirror_not_ready' });

  /** Runs the freshness check and the queries in one round trip. Returns [asOf, ...results]. */
  async function query(ctx, statements) {
    const db = database(ctx);
    let results;
    try {
      results = await db.batch([db.prepare(META_SQL), ...statements.map(([sql, params]) => db.prepare(sql).bind(...params))]);
    } catch (error) {
      if (/no such table|no such column/i.test(String(error?.message))) {
        throw notReady();
      }
      throw new UpstreamError('the catalog database did not answer', { retryable: true, code: 'mirror_error' });
    }
    const dataAsOf = Number(results[0].results?.[0]?.value);
    if (!Number.isFinite(dataAsOf) || dataAsOf <= 0) {
      throw notReady();
    }
    const ageMinutes = (now() - dataAsOf) / 60_000;
    if (ageMinutes > maxAgeMinutes) {
      throw new UpstreamError(`the catalog copy is out of date (its data is ${formatAge(ageMinutes)} old), so no prices or stock are shown`, {
        retryable: true,
        retryAfter: syncMinutes * 60,
        code: 'mirror_stale',
      });
    }
    return [new Date(dataAsOf).toISOString(), ...results.slice(1).map((r) => r.results ?? [])];
  }

  /**
   * @param {object} f  compileFilter() input plus { sort, order, limit, offset, nameFirst, rankIds }
   *                    rankIds: an ordered ID list (semantic search) – results follow it, paginated here.
   * @returns {Promise<{asOf, products, total}>}  products carry `matching_variant_ids` when variant filters
   *                    were used and the product has variants.
   */
  async function searchProducts(ctx, f) {
    const { cte, where, variantCond, params, p } = compileFilter({ ...f, ids: f.rankIds ?? f.ids });
    const filterParams = [...params];
    const matching = variantCond
      ? `, CASE WHEN p.offer_ids != '[]' THEN (SELECT json_group_array(variant_id) FROM (SELECT v.variant_id FROM product_variants AS v WHERE v.product_id = p.id AND ${variantCond} LIMIT 10)) END AS matching`
      : ', NULL AS matching';
    const shape = (rows) =>
      rows.map((r) => {
        const product = JSON.parse(r.summary);
        if (r.matching) {
          product.matching_variant_ids = JSON.parse(r.matching);
        }
        return product;
      });
    if (f.rankIds) {
      const [asOf, rows] = await query(ctx, [[`${cte}SELECT p.id, p.summary${matching} FROM products AS p WHERE ${where}`, params]]);
      const rank = new Map(f.rankIds.map((id, i) => [id, i]));
      rows.sort((a, b) => rank.get(a.id) - rank.get(b.id));
      return { asOf, products: shape(rows.slice(f.offset, f.offset + f.limit)), total: rows.length };
    }
    let order = ORDER[f.sort]?.[f.order];
    if (!order) {
      throw new Error(`unknown sort ${f.sort} ${f.order}`);
    }
    if (f.nameFirst && f.terms?.length) {
      order = `CASE WHEN ${f.terms.map((t) => `p.name_sort LIKE ${p(likePattern(t))} ESCAPE '\\'`).join(' AND ')} THEN 0 ELSE 1 END, ${order}`;
    }
    const sql = `${cte}SELECT p.summary, COUNT(*) OVER () AS total${matching} FROM products AS p WHERE ${where} ORDER BY ${order} LIMIT ${p(f.limit)} OFFSET ${p(f.offset)}`;
    const statements = [[sql, params]];
    if (f.offset > 0) {
      statements.push([`${cte}SELECT COUNT(*) AS total FROM products AS p WHERE ${where}`, filterParams]);
    }
    const [asOf, rows, countRows] = await query(ctx, statements);
    const total = rows.length ? rows[0].total : countRows ? countRows[0].total : 0;
    return { asOf, products: shape(rows), total };
  }

  /**
   * Products by product ID, variant ID or slug, any visibility (like their storefront URLs).
   * @returns {Promise<{asOf, products: Map<number, {detail, variants, row}>, resolve: (input) => number|null}>}
   */
  async function loadProducts(ctx, { ids = [], slugs = [] }) {
    const idJson = JSON.stringify(ids);
    const slugJson = JSON.stringify(slugs);
    const [asOf, rows, variantMap, variants] = await query(ctx, [
      [
        'SELECT p.id, p.slug, p.category_ids, p.google_category, p.stock_status, d.detail FROM products AS p JOIN product_details AS d ON d.id = p.id WHERE p.id IN (SELECT value FROM json_each(?1)) OR p.slug IN (SELECT value FROM json_each(?2)) OR p.id IN (SELECT product_id FROM product_variants WHERE variant_id IN (SELECT value FROM json_each(?1)))',
        [idJson, slugJson],
      ],
      ['SELECT variant_id, product_id FROM product_variants WHERE variant_id IN (SELECT value FROM json_each(?1))', [idJson]],
      [
        'SELECT v.* FROM product_variants AS v WHERE v.product_id IN (SELECT id FROM products WHERE id IN (SELECT value FROM json_each(?1)) OR slug IN (SELECT value FROM json_each(?2))) OR v.product_id IN (SELECT product_id FROM product_variants WHERE variant_id IN (SELECT value FROM json_each(?1))) ORDER BY v.product_id, v.position',
        [idJson, slugJson],
      ],
    ]);
    const products = new Map();
    for (const r of rows) {
      products.set(r.id, { row: r, detail: JSON.parse(r.detail), variants: [] });
    }
    for (const v of variants) {
      products.get(v.product_id)?.variants.push(v);
    }
    const byVariant = new Map(variantMap.map((r) => [r.variant_id, r.product_id]));
    const bySlug = new Map(rows.map((r) => [r.slug, r.id]));
    return {
      asOf,
      products,
      resolve(input) {
        if (typeof input === 'number') {
          return products.has(input) ? input : (byVariant.get(input) ?? null);
        }
        return bySlug.get(input) ?? null;
      },
    };
  }

  /** One product by id (its own, or one of its variants') or slug. */
  async function productDetails(ctx, { id, slug }) {
    const loaded = await loadProducts(ctx, id !== undefined ? { ids: [id] } : { slugs: [slug] });
    const pid = loaded.resolve(id !== undefined ? id : slug);
    return { asOf: loaded.asOf, product: pid === null ? null : loaded.products.get(pid).detail };
  }

  /**
   * Categories with browsable products, top level by default, name order.
   * @param {object} f  { search, parent, excludeIds, limit, offset }
   */
  async function listCategories(ctx, f) {
    const params = [];
    const p = (v) => {
      params.push(v);
      return `?${params.length}`;
    };
    const where = ['count > 0'];
    if (f.excludeIds.length) {
      where.push(`id NOT IN (SELECT value FROM json_each(${p(JSON.stringify(f.excludeIds))}))`);
    }
    if (f.parent !== undefined) {
      where.push(`parent = ${p(f.parent)}`);
    }
    if (f.search) {
      where.push(`search_text LIKE ${p(likePattern(fold(f.search)))} ESCAPE '\\'`);
    }
    const filter = `FROM categories WHERE ${where.join(' AND ')}`;
    const filterParams = [...params];
    const statements = [[`SELECT item, COUNT(*) OVER () AS total ${filter} ORDER BY name_sort, id LIMIT ${p(f.limit)} OFFSET ${p(f.offset)}`, params]];
    if (f.offset > 0) {
      statements.push([`SELECT COUNT(*) AS total ${filter}`, filterParams]);
    }
    const [asOf, rows, countRows] = await query(ctx, statements);
    const total = rows.length ? rows[0].total : countRows ? countRows[0].total : 0;
    return { asOf, categories: rows.map((r) => JSON.parse(r.item)), total };
  }

  /**
   * What the matching products offer: count, price range, stock, top categories, and the colours / sizes /
   * materials of the matching variants (each with the number of products that have it).
   */
  async function facets(ctx, f, top) {
    const { cte, where, variantCond, params } = compileFilter(f);
    const vWhere = variantCond ? ` AND ${variantCond}` : '';
    const attribute = (key) => [
      `${cte}SELECT DISTINCT v.product_id AS pid, v.${key} AS k, json_extract(v.attrs, '$.${key}') AS label FROM products AS p JOIN product_variants AS v ON v.product_id = p.id WHERE ${where}${vWhere} AND v.${key} != ''`,
      params,
    ];
    const [asOf, totals, stock, cats, colors, sizes, materials] = await query(ctx, [
      [`${cte}SELECT COUNT(*) AS n, MIN(p.price_min) AS lo, MAX(p.price_max) AS hi FROM products AS p WHERE ${where}`, params],
      [`${cte}SELECT p.stock_status AS k, COUNT(*) AS n FROM products AS p WHERE ${where} GROUP BY p.stock_status`, params],
      [
        `${cte}SELECT c.item AS item, COUNT(*) AS n FROM products AS p, json_each(p.category_ids) AS pc JOIN categories AS c ON c.id = pc.value WHERE ${where} GROUP BY pc.value ORDER BY n DESC, c.name_sort LIMIT ${top}`,
        params,
      ],
      attribute('color'),
      attribute('size'),
      attribute('material'),
    ]);
    // "Kék/Fehér" counts for both colours; counts are distinct products.
    const values = (rows) => {
      const map = new Map();
      for (const r of rows) {
        const labels = String(r.label ?? r.k).split(/\s*\/\s*/);
        for (const label of labels) {
          const key = fold(label);
          if (!key) {
            continue;
          }
          const entry = map.get(key) ?? { value: label, products: new Set() };
          entry.products.add(r.pid);
          map.set(key, entry);
        }
      }
      return [...map.values()]
        .map((e) => ({ value: e.value, count: e.products.size }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
        .slice(0, top);
    };
    return {
      asOf,
      total_products: totals[0]?.n ?? 0,
      price: { min: major(totals[0]?.lo), max: major(totals[0]?.hi), currency: cfg.currency.code },
      stock: Object.fromEntries(stock.map((r) => [r.k, r.n])),
      categories: cats.map((r) => {
        const c = JSON.parse(r.item);
        return { id: c.id, name: c.name, slug: c.slug, url: c.url, count: r.n };
      }),
      colors: values(colors),
      sizes: values(sizes),
      materials: values(materials),
    };
  }

  /**
   * Products like `id`: sharing a category (then the parent category), within half to double its price,
   * ordered by price closeness; or, with `rankIds` from the vector index, in that order.
   */
  async function similar(ctx, { id, limit, inStockOnly, purchasableOnly, rankIds }) {
    const [asOf, baseRows] = await query(ctx, [['SELECT id, price_min, price_max, category_ids, summary FROM products WHERE id = ?1 OR id = (SELECT product_id FROM product_variants WHERE variant_id = ?1 LIMIT 1) ORDER BY id = ?1 DESC LIMIT 1', [id]]]);
    if (!baseRows.length) {
      return { asOf, base: null, products: [] };
    }
    const base = baseRows[0];
    const common = { inStockOnly, purchasableOnly, excludeId: base.id, limit, offset: 0 };
    if (rankIds) {
      const r = await searchProducts(ctx, { ...common, rankIds: rankIds.filter((x) => x !== base.id) });
      return { asOf: r.asOf, base: JSON.parse(base.summary), products: r.products, method: 'meaning' };
    }
    const mid = ((base.price_min ?? 0) + (base.price_max ?? base.price_min ?? 0)) / 2;
    const run = async (categoryIds) => {
      const { where, params, p } = compileFilter({ ...common, categoryIds });
      const sql = `SELECT p.summary FROM products AS p WHERE ${where} AND p.price_max >= ${p(Math.floor(mid * 0.5))} AND p.price_min <= ${p(Math.ceil(mid * 2))} ORDER BY ABS((COALESCE(p.price_min, 0) + COALESCE(p.price_max, 0)) / 2.0 - ${p(mid)}), p.id DESC LIMIT ${p(limit)}`;
      const [, rows] = await query(ctx, [[sql, params]]);
      return rows.map((r) => JSON.parse(r.summary));
    };
    const cats = JSON.parse(base.category_ids);
    let products = cats.length ? await run(cats) : [];
    if (products.length < limit && cats.length) {
      const [, parents] = await query(ctx, [['SELECT DISTINCT c.id FROM categories AS c JOIN categories AS child ON child.parent = c.id WHERE child.id IN (SELECT value FROM json_each(?1)) UNION SELECT child.id FROM categories AS child WHERE child.parent IN (SELECT parent FROM categories WHERE id IN (SELECT value FROM json_each(?1)) AND parent != 0)', [JSON.stringify(cats)]]]);
      const wider = await run([...cats, ...parents.map((r) => r.id)]);
      const seen = new Set(products.map((x) => x.id));
      products = [...products, ...wider.filter((x) => !seen.has(x.id))].slice(0, limit);
    }
    return { asOf, base: JSON.parse(base.summary), products, method: 'category_price' };
  }

  /** Price drops / increases (from the price history) and newly listed products since `since` (ms). */
  async function changes(ctx, { since, limit }) {
    const history = (direction) => [
      `SELECT h.product_id, h.variant_id, h.old_price, h.new_price, h.changed_at, p.summary FROM price_history AS h JOIN products AS p ON p.id = h.product_id WHERE h.changed_at >= ?1 AND h.new_price ${direction} h.old_price AND p.in_catalog = 1 ORDER BY ABS(h.old_price - h.new_price) * 1.0 / MAX(h.old_price, 1) DESC, h.changed_at DESC LIMIT ?2`,
      [since, limit * 5],
    ];
    const [asOf, drops, rises, fresh] = await query(ctx, [
      history('<'),
      history('>'),
      ['SELECT p.summary, h.first_seen_at FROM products AS p JOIN product_history AS h ON h.product_id = p.id WHERE h.first_seen_at >= ?1 AND p.in_catalog = 1 ORDER BY h.first_seen_at DESC, p.id DESC LIMIT ?2', [since, limit]],
    ]);
    const shape = (rows) => {
      const seen = new Set();
      const out = [];
      for (const r of rows) {
        if (seen.has(r.product_id) || out.length >= limit) {
          continue;
        }
        seen.add(r.product_id);
        out.push({
          ...JSON.parse(r.summary),
          ...(r.variant_id !== r.product_id ? { changed_variant_id: r.variant_id } : {}),
          old_price: major(r.old_price),
          new_price: major(r.new_price),
          change_percent: Math.round(((r.new_price - r.old_price) / Math.max(r.old_price, 1)) * 1000) / 10,
          changed_at: new Date(r.changed_at).toISOString(),
        });
      }
      return out;
    };
    return {
      asOf,
      price_drops: shape(drops),
      price_increases: shape(rises),
      new_products: fresh.map((r) => ({ ...JSON.parse(r.summary), first_seen_at: new Date(r.first_seen_at).toISOString() })),
    };
  }

  /** Sync bookkeeping for the status endpoint (no freshness check). */
  async function status(ctx) {
    const db = database(ctx);
    try {
      const { results } = await db.prepare("SELECT key, value FROM sync_meta WHERE key != 'lease'").all();
      return Object.fromEntries((results ?? []).map((r) => [r.key, r.value]));
    } catch {
      return {};
    }
  }

  return { searchProducts, productDetails, loadProducts, listCategories, facets, similar, changes, status, database, major };
}
