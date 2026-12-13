/**
 * The catalog mirror: a copy of the store's public catalog in Cloudflare D1.
 *
 * The scheduled sync (src/sync.mjs) writes these tables from the product feed (src/feed.mjs) or from a
 * Store API crawl. The MCP tools only read them, so agent traffic never reaches the store, whatever the
 * filters or the sort order.
 *
 * Every answer carries `data_as_of`: when the data was produced (the feed's lastBuildDate, or the end of the
 * Store API crawl). A copy older than
 * `catalog.mirror.maxAgeMinutes` is not served: the tools answer with a retryable error instead of
 * outdated prices and stock.
 *
 * Matching follows the Store API where it matters:
 *  - query: every word must occur in the product name, a variant name, a SKU / GTIN or a variant attribute,
 *    case- and accent-insensitive (the Store API matches the whole query as one substring of the title or the
 *    SKU, so this finds at least as much); without an explicit sort, products whose own name matches come
 *    first;
 *  - category: the category and all of its descendants (WordPress tax_query, include_children);
 *  - min_price / max_price: overlap with the product's price range (the Store API price filter);
 *  - visibility: searches see "search"-visible products, browsing sees "catalog"-visible ones;
 *  - popularity (Store API crawl only): WooCommerce's own order (total sales, then newest ID);
 *  - date: the Store API crawl captures the newest products in WooCommerce's order (one page); everything
 *    else, and every feed product, is ordered by product ID, newest first.
 */
import { UpstreamError } from './store-api.mjs';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL,
    skus TEXT NOT NULL,
    offer_ids TEXT NOT NULL,
    search_text TEXT NOT NULL,
    name_sort TEXT NOT NULL,
    category_ids TEXT NOT NULL,
    price_min INTEGER,
    price_max INTEGER,
    on_sale INTEGER NOT NULL,
    stock_status TEXT NOT NULL,
    purchasable INTEGER NOT NULL,
    in_catalog INTEGER NOT NULL,
    in_search INTEGER NOT NULL,
    popularity_rank INTEGER,
    date_rank INTEGER,
    summary TEXT NOT NULL,
    hash TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS products_slug ON products (slug)',
  'CREATE TABLE IF NOT EXISTS product_details (id INTEGER PRIMARY KEY, detail TEXT NOT NULL, hash TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY,
    parent INTEGER NOT NULL,
    slug TEXT NOT NULL,
    name_sort TEXT NOT NULL,
    search_text TEXT NOT NULL,
    count INTEGER NOT NULL,
    item TEXT NOT NULL
  )`,
  'CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT)',
];

export const PRODUCT_COLUMNS = ['id', 'slug', 'skus', 'offer_ids', 'search_text', 'name_sort', 'category_ids', 'price_min', 'price_max', 'on_sale', 'stock_status', 'purchasable', 'in_catalog', 'in_search', 'popularity_rank', 'date_rank', 'summary', 'hash'];
export const DETAIL_COLUMNS = ['id', 'detail', 'hash'];
export const CATEGORY_COLUMNS = ['id', 'parent', 'slug', 'name_sort', 'search_text', 'count', 'item'];

/**
 * Case-, accent- and dash-insensitive form used for matching and sorting ("Kék Fotel – Új" → "kek fotel - uj").
 * WordPress texturizes "-" into "–" in some places and not in others, so all dashes compare equal.
 */
export function fold(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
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
  popularity: { desc: 'popularity_rank IS NULL, popularity_rank ASC, id DESC', asc: 'popularity_rank IS NULL, popularity_rank DESC, id ASC' },
  date: { desc: 'date_rank IS NULL, date_rank ASC, id DESC', asc: 'date_rank IS NOT NULL, date_rank DESC, id ASC' },
  title: { asc: 'name_sort ASC, id ASC', desc: 'name_sort DESC, id DESC' },
  price: { asc: 'price_min IS NULL, price_min ASC, id ASC', desc: 'price_max IS NULL, price_max DESC, id DESC' },
};

const META_SQL = "SELECT key, value FROM sync_meta WHERE key = 'data_as_of'";

/**
 * Upsert from one JSON array parameter: a single statement writes any number of rows, so a sync needs a
 * handful of queries however large the catalog is.
 */
export function upsertSql(table, columns, key = 'id') {
  const values = columns.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  const updates = columns
    .filter((c) => c !== key)
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  return `INSERT INTO ${table} (${columns.join(', ')}) SELECT ${values} FROM json_each(?1) WHERE true ON CONFLICT(${key}) DO UPDATE SET ${updates}`;
}

const formatAge = (minutes) => (minutes < 120 ? `${Math.round(minutes)} minutes` : `${Math.round(minutes / 60)} hours`);

/**
 * Reads the mirror for the tools. `getDb(ctx)` returns the D1 binding of the current request.
 */
export function createMirror(cfg, { now = () => Date.now() } = {}) {
  const { binding, maxAgeMinutes, syncMinutes } = cfg.catalog.mirror;

  function database(ctx) {
    const db = ctx?.env?.[binding];
    if (!db || typeof db.prepare !== 'function') {
      throw new UpstreamError(`the catalog database is not connected (D1 binding "${binding}" is missing)`, { code: 'mirror_unbound' });
    }
    return db;
  }

  /** Runs the freshness check and the queries in one round trip. Returns [asOf, ...results]. */
  async function query(ctx, statements) {
    const db = database(ctx);
    let results;
    try {
      results = await db.batch([db.prepare(META_SQL), ...statements.map(([sql, params]) => db.prepare(sql).bind(...params))]);
    } catch (error) {
      if (/no such table/i.test(String(error?.message))) {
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

  const notReady = () =>
    new UpstreamError('the catalog copy is not ready yet (the first synchronization with the store has not finished)', { retryable: true, retryAfter: syncMinutes * 60, code: 'mirror_not_ready' });

  /**
   * @param {object} f  { terms, category: {id}|{slug}, skus, minPrice, maxPrice (minor units), inStockOnly,
   *                     onSale, purchasableOnly, searchMode, sort, order, limit, offset }
   * @returns {Promise<{asOf: string, products: object[], total: number}>}
   */
  async function searchProducts(ctx, f) {
    const params = [];
    const p = (v) => {
      params.push(v);
      return `?${params.length}`;
    };
    const where = [f.searchMode ? 'in_search = 1' : 'in_catalog = 1'];
    let tree = '';
    if (f.category) {
      const match = f.category.id !== undefined ? `id = ${p(f.category.id)}` : `slug = ${p(f.category.slug)}`;
      tree = `WITH RECURSIVE tree(id) AS (SELECT id FROM categories WHERE ${match} UNION SELECT c.id FROM categories AS c JOIN tree ON c.parent = tree.id) `;
      where.push('EXISTS (SELECT 1 FROM json_each(products.category_ids) AS pc WHERE pc.value IN (SELECT id FROM tree))');
    }
    if (f.purchasableOnly) {
      where.push('purchasable = 1');
    }
    for (const term of f.terms ?? []) {
      where.push(`search_text LIKE ${p(likePattern(term))} ESCAPE '\\'`);
    }
    if (f.skus) {
      where.push(`EXISTS (SELECT 1 FROM json_each(products.skus) AS s WHERE s.value IN (SELECT value FROM json_each(${p(JSON.stringify(f.skus))})))`);
    }
    if (f.minPrice !== undefined) {
      where.push(`price_max >= ${p(f.minPrice)}`);
    }
    if (f.maxPrice !== undefined) {
      where.push(`price_min <= ${p(f.maxPrice)}`);
    }
    if (f.inStockOnly) {
      where.push("stock_status = 'instock'");
    }
    if (f.onSale !== undefined) {
      where.push(`on_sale = ${p(f.onSale ? 1 : 0)}`);
    }
    const filter = `FROM products WHERE ${where.join(' AND ')}`;
    const filterParams = [...params]; // the count query binds these only
    let order = ORDER[f.sort]?.[f.order];
    if (!order) {
      throw new Error(`unknown sort ${f.sort} ${f.order}`);
    }
    if (f.nameFirst && f.terms?.length) {
      // Default order for a query: products whose own name has every word before those matched elsewhere.
      order = `CASE WHEN ${f.terms.map((t) => `name_sort LIKE ${p(likePattern(t))} ESCAPE '\\'`).join(' AND ')} THEN 0 ELSE 1 END, ${order}`;
    }
    const sql = `${tree}SELECT summary, COUNT(*) OVER () AS total ${filter} ORDER BY ${order} LIMIT ${p(f.limit)} OFFSET ${p(f.offset)}`;
    const statements = [[sql, params]];
    if (f.offset > 0) {
      statements.push([`${tree}SELECT COUNT(*) AS total ${filter}`, filterParams]); // a page past the end has no rows to carry the total
    }
    const [asOf, rows, countRows] = await query(ctx, statements);
    const total = rows.length ? rows[0].total : countRows ? countRows[0].total : 0;
    return { asOf, products: rows.map((r) => JSON.parse(r.summary)), total };
  }

  /**
   * One product by id (its own, or the id of one of its variants) or slug, any catalog visibility (like its
   * storefront URL). null when not found.
   */
  async function productDetails(ctx, { id, slug }) {
    const statement =
      id !== undefined
        ? [
            'SELECT d.detail FROM products AS p JOIN product_details AS d ON d.id = p.id WHERE p.id = ?1 OR EXISTS (SELECT 1 FROM json_each(p.offer_ids) AS o WHERE o.value = ?1) ORDER BY p.id = ?1 DESC LIMIT 1',
            [id],
          ]
        : ['SELECT d.detail FROM products AS p JOIN product_details AS d ON d.id = p.id WHERE p.slug = ?1 ORDER BY p.id LIMIT 1', [slug]];
    const [asOf, rows] = await query(ctx, [statement]);
    return { asOf, product: rows.length ? JSON.parse(rows[0].detail) : null };
  }

  /**
   * Non-empty categories, top level by default, name order (like the Store API with hide_empty).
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

  return { searchProducts, productDetails, listCategories };
}
