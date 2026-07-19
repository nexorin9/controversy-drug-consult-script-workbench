import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import { getDb } from './db_client.js';
import { FactCardSchema, validateVersionIncrement } from '../../shared/schemas.js';
import type { FactCard, FactCardPayload, StoredFactCard } from '../../shared/types.js';

export { FactCardSchema };

type FactCardRow = {
  drug_id: string;
  version: number;
  fda_label_url: string;
  cms_ncd_url: string;
  fda_status: FactCard['fda_status'];
  cms_status: FactCard['cms_status'];
  payload: string;
  updated_at: string;
  ttl_days: number;
  is_active: number;
};

function parsePayload(payload: string): FactCardPayload {
  return JSON.parse(payload) as FactCardPayload;
}

function rowToCard(row: FactCardRow, now: Date): StoredFactCard {
  const card: FactCard = {
    drug_id: row.drug_id,
    version: row.version,
    fda_label_url: row.fda_label_url,
    cms_ncd_url: row.cms_ncd_url,
    fda_status: row.fda_status,
    cms_status: row.cms_status,
    payload: parsePayload(row.payload),
    updated_at: row.updated_at,
    ttl_days: row.ttl_days,
    is_active: row.is_active === 1,
  };
  return {
    ...card,
    isExpired: CardStore.checkTtl(card, now),
  };
}

/**
 * 事实卡版本库。所有写入先走 Zod 校验，再写入 STRICT SQLite 表。
 * 版本号只允许递增，避免用旧资料静默覆盖当前事实卡。
 */
export class CardStore {
  public constructor(private readonly db: Database = getDb()) {}

  public static validateSchema(card: unknown): FactCard {
    return FactCardSchema.parse(card);
  }

  public validateSchema(card: unknown): FactCard {
    return CardStore.validateSchema(card);
  }

  public static checkTtl(card: Pick<FactCard, 'updated_at' | 'ttl_days'>, now = new Date()): boolean {
    const updatedAt = new Date(card.updated_at);
    if (Number.isNaN(updatedAt.getTime())) {
      return true;
    }
    const expiresAt = updatedAt.getTime() + card.ttl_days * 24 * 60 * 60 * 1000;
    return now.getTime() >= expiresAt;
  }

  public checkTtl(card: Pick<FactCard, 'updated_at' | 'ttl_days'>, now = new Date()): boolean {
    return CardStore.checkTtl(card, now);
  }

  public insert(input: unknown): StoredFactCard {
    const card = CardStore.validateSchema(input);
    const current = this.db
      .prepare('SELECT MAX(version) AS version FROM fact_cards WHERE drug_id = ?')
      .get(card.drug_id) as { version: number | null };
    validateVersionIncrement(card.version, current.version);

    this.db
      .prepare(
        `INSERT INTO fact_cards
          (drug_id, version, fda_label_url, cms_ncd_url, fda_status, cms_status,
           payload, updated_at, ttl_days, is_active)
         VALUES (@drug_id, @version, @fda_label_url, @cms_ncd_url, @fda_status,
           @cms_status, @payload, @updated_at, @ttl_days, @is_active)`,
      )
      .run({
        drug_id: card.drug_id,
        version: card.version,
        fda_label_url: card.fda_label_url,
        cms_ncd_url: card.cms_ncd_url,
        fda_status: card.fda_status,
        cms_status: card.cms_status,
        payload: JSON.stringify(card.payload),
        updated_at: card.updated_at,
        ttl_days: card.ttl_days,
        is_active: card.is_active === false ? 0 : 1,
      });

    return this.getById(card.drug_id, card.version) as StoredFactCard;
  }

  public getById(drugId: string, version?: number, now = new Date()): StoredFactCard | null {
    const row = version === undefined
      ? this.db
          .prepare(
            `SELECT * FROM fact_cards
             WHERE drug_id = ? AND is_active = 1
             ORDER BY version DESC LIMIT 1`,
          )
          .get(drugId)
      : this.db
          .prepare('SELECT * FROM fact_cards WHERE drug_id = ? AND version = ?')
          .get(drugId, version);
    return row === undefined ? null : rowToCard(row as FactCardRow, now);
  }

  public listActive(now = new Date()): StoredFactCard[] {
    const rows = this.db
      .prepare(
        `SELECT fc.* FROM fact_cards fc
         INNER JOIN (
           SELECT drug_id, MAX(version) AS version
           FROM fact_cards WHERE is_active = 1 GROUP BY drug_id
         ) latest ON latest.drug_id = fc.drug_id AND latest.version = fc.version
         ORDER BY fc.drug_id`,
      )
      .all() as FactCardRow[];
    return rows.map((row) => rowToCard(row, now));
  }

  public deactivate(drugId: string, version?: number): boolean {
    const result = version === undefined
      ? this.db.prepare('UPDATE fact_cards SET is_active = 0 WHERE drug_id = ? AND is_active = 1').run(drugId)
      : this.db
          .prepare('UPDATE fact_cards SET is_active = 0 WHERE drug_id = ? AND version = ?')
          .run(drugId, version);
    return result.changes > 0;
  }

  public seedFromDirectory(directory: string): StoredFactCard[] {
    const seeded: StoredFactCard[] = [];
    for (const filename of readdirSync(directory).filter((name) => name.endsWith('.json')).sort()) {
      const parsed = CardStore.validateSchema(JSON.parse(readFileSync(join(directory, filename), 'utf8')));
      const existing = this.getById(parsed.drug_id, parsed.version);
      if (existing !== null) {
        seeded.push(existing);
      } else {
        seeded.push(this.insert(parsed));
      }
    }
    return seeded;
  }
}

export type { FactCardPayload };
