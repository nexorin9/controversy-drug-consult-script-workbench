/**
 * SQLite 迁移脚本
 *
 * 职责：
 *   1) 读 schema.sql 并按 `;` 拆分执行（每条 statement 独立 try/catch）
 *   2) 幂等：使用 IF NOT EXISTS + user_version 标记
 *   3) 暴露 runMigrate(db: Database) 给 db_client.ts 与测试调用
 *
 * 注意：better-sqlite3 在 STRICT 表上执行 INSERT 非法类型时会抛 SqliteError，
 * 故 schema.sql 已显式声明 STRICT，所有列类型必须严格匹配。
 */

import type { Database } from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * 按 `;` 拆分 SQL 语句（忽略空行与行首 `--` 注释）
 *
 * 简单可靠：本项目 schema.sql 全为单行 statement，无 BEGIN..END 块，无触发器。
 * 若未来加入 PRAGMA 跨语句或复合触发器，需要换 sql-template-string 之类的解析器。
 */
function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface MigrateResult {
  statementsRun: number;
  userVersion: number;
}

/**
 * 在已打开的 db 连接上跑迁移（幂等）。
 *
 * @param db     better-sqlite3 Database 实例（已 set PRAGMA foreign_keys/WAL）
 * @param sqlDir 可选，自定义 schema.sql 所在目录（测试用）
 */
export function runMigrate(db: Database, sqlDir?: string): MigrateResult {
  const schemaPath =
    sqlDir !== undefined
      ? resolve(sqlDir, 'schema.sql')
      : resolve(__dirname, 'schema.sql');

  const raw = readFileSync(schemaPath, 'utf8');
  const statements = splitStatements(raw);

  const applyAll = db.transaction(() => {
    for (const stmt of statements) {
      db.exec(stmt);
    }
  });
  applyAll();

  const row = db.pragma('user_version', { simple: true }) as number;
  return { statementsRun: statements.length, userVersion: row };
}