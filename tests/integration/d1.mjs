// 基于 Node.js 24 原生 node:sqlite 的离线 D1 模拟器（支持真实事务回滚与故障注入）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_SCHEMA_PATH = join(process.cwd(), 'services', 'schema.sql');

export function createOfflineD1(schemaPath = DEFAULT_SCHEMA_PATH) {
  const schemaSql = readFileSync(schemaPath, 'utf8');
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);

  let failMode = false;
  const assertHealthy = () => {
    if (failMode) throw new Error('模拟 D1 数据库不可用');
  };

  function makeStatement(sql, boundValues = []) {
    return {
      bind(...values) {
        return makeStatement(sql, values);
      },
      async run() {
        assertHealthy();
        const res = raw.prepare(sql).run(...boundValues);
        return { success: true, meta: { changes: Number(res.changes ?? 0) } };
      },
      async first() {
        assertHealthy();
        const row = raw.prepare(sql).get(...boundValues);
        return row ?? null;
      },
      async all() {
        assertHealthy();
        const rows = raw.prepare(sql).all(...boundValues);
        return { results: rows };
      },
    };
  }

  const db = {
    prepare: (sql) => makeStatement(sql),
    async batch(statements) {
      assertHealthy();
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        raw.exec('COMMIT');
        return results;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };

  return {
    db,
    raw,
    setFailMode(enabled) {
      failMode = Boolean(enabled);
    },
    countRows(table) {
      const row = raw.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get();
      return Number(row?.cnt ?? 0);
    },
    allRows(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
  };
}
