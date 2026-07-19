/**
 * BFF 后端 SQLite 单例 db 连接
 *
 * 职责：
 *   1) 维护全局单例 Database 实例（better-sqlite3 同步 API）
 *   2) 启动时设置 PRAGMA：WAL 模式 + foreign_keys=ON + busy_timeout
 *   3) 调用 runMigrate() 幂等建表
 *   4) 提供 getDb() / closeDb() / resetDbForTest() 三个访问点
 *
 * 注意：
 *   - better-sqlite3 是同步的；调用方在路由内 await 仅用于 I/O 边界（HTTP 请求）
 *   - 测试通过 resetDbForTest() 切换到内存库，避免污染 data/workbench.db
 */

import Database, { type Database as DBType } from 'better-sqlite3';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { runMigrate } from '../db/migrate.js';

const DEFAULT_DB_PATH =
  process.env.DB_PATH ?? resolve(process.cwd(), 'data', 'workbench.db');
const DEFAULT_IN_MEMORY = ':memory:';

let instance: DBType | null = null;
let instancePath: string | null = null;

/**
 * 打开/复用 db 连接。首次调用会执行迁移。
 *
 * @param dbPath 文件路径或 ":memory:"。省略则用 DB_PATH 或默认 data/workbench.db
 */
export function openDb(dbPath: string = DEFAULT_DB_PATH): DBType {
  if (instance && instancePath === dbPath) {
    return instance;
  }
  if (instance && instancePath !== dbPath) {
    closeDb();
  }

  if (dbPath !== DEFAULT_IN_MEMORY) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);

  // 性能与并发
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  // 迁移
  runMigrate(db);

  instance = db;
  instancePath = dbPath;
  return db;
}

/**
 * 取当前 db 单例。若未打开则按默认路径打开。
 */
export function getDb(): DBType {
  if (!instance) {
    return openDb();
  }
  return instance;
}

/**
 * 关闭 db（释放文件锁）。幂等：未打开时返回 false。
 */
export function closeDb(): boolean {
  if (!instance) {
    return false;
  }
  try {
    instance.close();
  } catch {
    // ignore: best-effort close during shutdown
  }
  instance = null;
  instancePath = null;
  return true;
}

/**
 * 切换到内存库（仅供单测）。
 *
 * 测试用 fixture 调用此函数后，所有 getDb() 都会拿到同一个 :memory: 连接。
 * 调用方负责在 afterEach 调 closeDb() 释放。
 */
export function resetDbForTest(): DBType {
  closeDb();
  return openDb(DEFAULT_IN_MEMORY);
}

/**
 * 调试：当前 db 实际路径。测试时为 ":memory:"。
 */
export function currentDbPath(): string | null {
  return instancePath;
}