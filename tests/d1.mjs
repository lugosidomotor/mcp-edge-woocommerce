/**
 * Cloudflare D1 test double on node:sqlite: real SQL, the D1 call shapes the Worker uses
 * (prepare / bind / all / first / run, batch as one transaction).
 */
import { DatabaseSync } from 'node:sqlite';

export function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  const log = [];
  let failNext = null;

  const execute = (sql, params) => {
    if (failNext && failNext.test(sql)) {
      failNext = null;
      throw new Error('D1_ERROR: simulated failure');
    }
    log.push(sql);
    const statement = sqlite.prepare(sql);
    if (statement.columns().length) {
      return { success: true, results: statement.all(...params), meta: {} };
    }
    const r = statement.run(...params);
    return { success: true, results: [], meta: { changes: Number(r.changes) } };
  };

  function prepared(sql, params = []) {
    return {
      sql,
      params,
      bind: (...values) => {
        if (values.some((v) => v === undefined || typeof v === 'boolean')) {
          throw new TypeError(`D1 cannot bind ${values.map((v) => typeof v).join(', ')}`);
        }
        return prepared(sql, values);
      },
      all: async () => execute(sql, params),
      run: async () => execute(sql, params),
      first: async (column) => {
        const row = execute(sql, params).results[0];
        return row === undefined ? null : column ? row[column] : row;
      },
    };
  }

  return {
    prepare: (sql) => prepared(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((s) => execute(s.sql, s.params));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    /** Test helpers */
    sqlite,
    log,
    failOn(pattern) {
      failNext = pattern;
    },
    rows: (sql, ...params) => sqlite.prepare(sql).all(...params),
  };
}
