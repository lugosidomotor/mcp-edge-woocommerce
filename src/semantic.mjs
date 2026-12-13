/**
 * Search by meaning (optional, catalog.semantic): Workers AI embeddings in a Vectorize index.
 *
 * The sync embeds only products whose text changed (name, category path, attributes, start of the
 * description), at most `perSync` per run, so a large backlog drains over a few runs and the AI cost follows
 * the catalog's changes, not its size. A query is embedded once and matched against the index; the tools
 * then apply their usual filters to the nearest products in D1. Vectorize and D1 are separate stores: the
 * embeddings table records what the index holds, and any mismatch is repaired by the next sync.
 */
export const EMBED_BATCH = 50;

export function createSemantic(cfg) {
  const s = cfg.semantic;

  function bindings(env) {
    const ai = env?.[s.aiBinding];
    const index = env?.[s.indexBinding];
    return ai && typeof ai.run === 'function' && index && typeof index.query === 'function' ? { ai, index } : null;
  }

  async function embed(ai, texts) {
    const r = await ai.run(s.model, { text: texts });
    const data = r?.data ?? r?.response;
    if (!Array.isArray(data) || data.length !== texts.length || !data.every((v) => Array.isArray(v) && v.length)) {
      throw new Error('unexpected embedding response');
    }
    return data;
  }

  /** Product IDs nearest to a query, best first. */
  async function rank(env, query, topK = 100) {
    const b = bindings(env);
    if (!b) {
      throw new Error(`semantic search is not connected (bindings "${s.aiBinding}" / "${s.indexBinding}")`);
    }
    const [vector] = await embed(b.ai, [query]);
    const result = await b.index.query(vector, { topK });
    return (result?.matches ?? []).map((m) => Number(m.id)).filter(Number.isSafeInteger);
  }

  /** Product IDs nearest to a product already in the index. */
  async function neighbors(env, id, topK = 50) {
    const b = bindings(env);
    if (!b) {
      return null;
    }
    let result;
    if (typeof b.index.queryById === 'function') {
      result = await b.index.queryById(String(id), { topK });
    } else {
      const [stored] = (await b.index.getByIds([String(id)])) ?? [];
      if (!stored?.values) {
        return null;
      }
      result = await b.index.query(stored.values, { topK });
    }
    const ids = (result?.matches ?? []).map((m) => Number(m.id)).filter(Number.isSafeInteger);
    return ids.length ? ids : null;
  }

  return { enabled: s.enabled, bindings, embed, rank, neighbors, perSync: s.perSync };
}

/**
 * Brings the index in line with the copy: removes vectors of deleted products, embeds new and changed ones
 * (at most `limit`). Never throws: a failure is reported and repaired by the next run.
 */
export async function syncEmbeddings({ db, env, semantic, now, limit }) {
  const b = semantic.bindings(env);
  if (!b) {
    return { error: 'AI / Vectorize bindings missing' };
  }
  try {
    const gone = ((await db.prepare('SELECT product_id FROM embeddings WHERE product_id NOT IN (SELECT id FROM products)').all()).results ?? []).map((r) => r.product_id);
    if (gone.length) {
      await b.index.deleteByIds(gone.map(String));
      await db.prepare('DELETE FROM embeddings WHERE product_id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(gone)).run();
    }
    const pending = (await db.prepare('SELECT p.id, p.embed_text, p.embed_hash FROM products AS p LEFT JOIN embeddings AS e ON e.product_id = p.id WHERE e.product_id IS NULL OR e.text_hash != p.embed_hash ORDER BY p.id LIMIT ?1').bind(limit).all()).results ?? [];
    let embedded = 0;
    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      const chunk = pending.slice(i, i + EMBED_BATCH);
      const vectors = await semantic.embed(b.ai, chunk.map((r) => r.embed_text));
      await b.index.upsert(chunk.map((r, j) => ({ id: String(r.id), values: vectors[j] })));
      await db
        .prepare("INSERT INTO embeddings (product_id, text_hash, embedded_at) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?2 FROM json_each(?1) WHERE true ON CONFLICT(product_id) DO UPDATE SET text_hash = excluded.text_hash, embedded_at = excluded.embedded_at")
        .bind(JSON.stringify(chunk.map((r) => [r.id, r.embed_hash])), now())
        .run();
      embedded += chunk.length;
    }
    const left = await db.prepare('SELECT COUNT(*) AS n FROM products AS p LEFT JOIN embeddings AS e ON e.product_id = p.id WHERE e.product_id IS NULL OR e.text_hash != p.embed_hash').first('n');
    return { embedded, removed: gone.length, pending: left ?? 0 };
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 200) };
  }
}
