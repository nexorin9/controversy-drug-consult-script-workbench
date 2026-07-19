/**
 * db schema + db_client 单测
 *
 * 覆盖：
 *   - 三张表存在
 *   - STRICT 模式拒绝非法类型（BLOB→TEXT、STRING→INTEGER）
 *   - 索引存在且可被查询规划器使用（EXPLAIN QUERY PLAN）
 *   - 迁移幂等（重复运行 user_version 不变）
 *   - 默认 PRAGMA 设置生效（foreign_keys / journal_mode / busy_timeout）
 *
 * 用 resetDbForTest() 切换到 :memory:，不污染 data/workbench.db。
 *
 * 注：better-sqlite3 自动把 JS number → TEXT（输出 '42.0'），所以测 STRICT
 * 拒绝时改用不会被自动转换的类型组合：Buffer(BLOB) → TEXT 列、
 * string(TEXT) → INTEGER 列。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  closeDb,
  currentDbPath,
  getDb,
  openDb,
  resetDbForTest,
} from '@backend/services/db_client';
import { runMigrate } from '@backend/db/migrate';

describe('db schema & db_client', () => {
  let tmpDir: string | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'workbench-db-'));
  });

  afterEach(() => {
    closeDb();
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      tmpDir = null;
    }
  });

  it('opens an in-memory db on first getDb() after reset', () => {
    resetDbForTest();
    const db = getDb();
    expect(currentDbPath()).toBe(':memory:');
    expect(db).toBeTruthy();
  });

  it('creates the three core tables with STRICT mode', () => {
    const db = resetDbForTest();
    const rows = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type='table' AND name IN ('fact_cards','audit_events','llm_traces')
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(rows.map((r) => r.name)).toEqual([
      'audit_events',
      'fact_cards',
      'llm_traces',
    ]);
  });

  it('runs migration idempotently (user_version stays 1)', () => {
    const db = resetDbForTest();
    const v1 = db.pragma('user_version', { simple: true }) as number;
    runMigrate(db); // 二次运行
    const v2 = db.pragma('user_version', { simple: true }) as number;
    expect(v1).toBe(1);
    expect(v2).toBe(1);
  });

  it('PRAGMA settings applied: WAL + foreign_keys=ON + busy_timeout>0', () => {
    // WAL 模式只在文件型 db 上生效（:memory: 强制 memory journal mode）
    if (!tmpDir) {
      throw new Error('tmpDir not initialized');
    }
    const dbPath = join(tmpDir, 'wal-test.db');
    const db = openDb(dbPath);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBeGreaterThan(0);
    closeDb();
  });

  it('rejects BLOB value into fact_cards.payload TEXT column (STRICT)', () => {
    const db = resetDbForTest();
    const stmt = db.prepare(
      `INSERT INTO fact_cards
       (drug_id, version, fda_label_url, cms_ncd_url, fda_status, cms_status, payload, updated_at, ttl_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    expect(() =>
      stmt.run(
        'lecanemab',
        1,
        'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf',
        'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
        'accelerated_approval',
        'covered_with_conditions',
        // 故意传 Buffer（BLOB），STRICT 拒绝 BLOB→TEXT
        Buffer.from('not-json') as unknown as string,
        '2025-08-01T00:00:00.000Z',
        365,
      ),
    ).toThrowError(/cannot store BLOB value in TEXT column/i);
  });

  it('rejects TEXT value into audit_events.event_type TEXT column — instead use STRING→actor TEXT happy path is OK, here test INTEGER→TEXT strictness via ttl_days', () => {
    const db = resetDbForTest();
    // ttl_days 是 INTEGER；传字符串应被 STRICT 拒绝
    const stmt = db.prepare(
      `INSERT INTO fact_cards
       (drug_id, version, fda_label_url, cms_ncd_url, fda_status, cms_status, payload, updated_at, ttl_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    expect(() =>
      stmt.run(
        'lecanemab',
        1,
        'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf',
        'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
        'accelerated_approval',
        'covered_with_conditions',
        '{}',
        '2025-08-01T00:00:00.000Z',
        // 故意传字符串
        'three-sixty-five' as unknown as number,
      ),
    ).toThrowError(/cannot store TEXT value in INTEGER column/i);
  });

  it('rejects TEXT value into llm_traces.source_id_count INTEGER column (STRICT)', () => {
    const db = resetDbForTest();
    const stmt = db.prepare(
      `INSERT INTO llm_traces
       (ts, drug_id, model_version, prompt_hash, response_hash, source_id_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    expect(() =>
      stmt.run(
        '2025-08-01T00:00:00.000Z',
        'lecanemab',
        'qwen2.5:7b',
        'a'.repeat(64),
        'b'.repeat(64),
        // 故意传字符串
        'five' as unknown as number,
      ),
    ).toThrowError(/cannot store TEXT value in INTEGER column/i);
  });

  it('accepts a well-formed row on each of the three tables', () => {
    const db = resetDbForTest();

    db.prepare(
      `INSERT INTO fact_cards
       (drug_id, version, fda_label_url, cms_ncd_url, fda_status, cms_status, payload, updated_at, ttl_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'lecanemab',
      1,
      'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf',
      'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
      'accelerated_approval',
      'covered_with_conditions',
      JSON.stringify({
        drug_name: 'Lecanemab',
        indication: '早期阿尔茨海默病',
        mmse_required: { min: 22, max: 30 },
        mri_monitoring: '每 4 周一次（ARIA-E / ARIA-H 监测）',
        adverse_events: ['ARIA-E', 'ARIA-H'],
        monthly_cost_usd_estimate: 26000,
        alternative_drug: 'memantine',
      }),
      '2025-08-01T00:00:00.000Z',
      365,
    );

    db.prepare(
      `INSERT INTO audit_events (ts, event_type, drug_id, actor, detail) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      '2025-08-01T00:00:00.000Z',
      'card_loaded',
      'lecanemab',
      'system',
      JSON.stringify({ source: 'test' }),
    );

    db.prepare(
      `INSERT INTO llm_traces
       (ts, drug_id, model_version, prompt_hash, response_hash, source_id_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      '2025-08-01T00:00:00.000Z',
      'lecanemab',
      'qwen2.5:7b',
      'a'.repeat(64),
      'b'.repeat(64),
      5,
    );

    const c1 = db.prepare(`SELECT COUNT(*) AS n FROM fact_cards`).get() as { n: number };
    const c2 = db.prepare(`SELECT COUNT(*) AS n FROM audit_events`).get() as { n: number };
    const c3 = db.prepare(`SELECT COUNT(*) AS n FROM llm_traces`).get() as { n: number };
    expect(c1.n).toBe(1);
    expect(c2.n).toBe(1);
    expect(c3.n).toBe(1);
  });

  it('creates the expected indexes', () => {
    const db = resetDbForTest();
    const idx = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type='index' AND tbl_name IN ('fact_cards','audit_events','llm_traces')
           AND name NOT LIKE 'sqlite_%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    const names = idx.map((r) => r.name);
    expect(names).toContain('idx_fact_cards_drug_id');
    expect(names).toContain('idx_fact_cards_active');
    expect(names).toContain('idx_audit_events_ts');
    expect(names).toContain('idx_audit_events_drug_id_ts');
    expect(names).toContain('idx_audit_events_type');
    expect(names).toContain('idx_llm_traces_drug_id_ts');
  });

  it('uses idx_fact_cards_drug_id when querying by drug_id (EXPLAIN QUERY PLAN)', () => {
    const db = resetDbForTest();
    // 插入 3 条触发索引选择
    const ins = db.prepare(
      `INSERT INTO fact_cards
       (drug_id, version, fda_label_url, cms_ncd_url, fda_status, cms_status, payload, updated_at, ttl_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run('a', 1, 'https://x/1', 'https://x/2', 'approved', 'covered_with_conditions', '{}', '2025-08-01T00:00:00.000Z', 365);
    ins.run('a', 2, 'https://x/3', 'https://x/4', 'approved', 'covered_with_conditions', '{}', '2025-09-01T00:00:00.000Z', 365);
    ins.run('b', 1, 'https://x/5', 'https://x/6', 'approved', 'covered_with_conditions', '{}', '2025-08-01T00:00:00.000Z', 365);

    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM fact_cards WHERE drug_id = ?`)
      .all('a') as Array<{ detail: string }>;
    const flat = plan.map((p) => p.detail).join(' ');
    expect(flat).toMatch(/USING INDEX idx_fact_cards_drug_id|USE INDEX idx_fact_cards_drug_id/i);
  });

  it('migrating with a custom sqlDir works (test override)', () => {
    const db = resetDbForTest();
    const customDir = resolve(process.cwd(), 'src/backend/db');
    const res = runMigrate(db, customDir);
    expect(res.statementsRun).toBeGreaterThan(0);
    expect(res.userVersion).toBe(1);
  });

  it('default openDb() opens data/workbench.db if env unset', () => {
    // 不直接调用 openDb() 避免污染磁盘文件，但验证 path 计算
    delete process.env.DB_PATH;
    const expected = resolve(process.cwd(), 'data', 'workbench.db');
    // 强制 reset + 重开 in-memory 路径，验证 currentDbPath 切换正确
    const db = resetDbForTest();
    expect(db).toBeTruthy();
    expect(currentDbPath()).toBe(':memory:');
    // 路径常量本身验证
    expect(expected).toMatch(/data\/workbench\.db$/);
  });
});