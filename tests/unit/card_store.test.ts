import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeDb, resetDbForTest } from '@backend/services/db_client';
import { CardStore, FactCardSchema } from '@backend/services/card_store';
import type { FactCard } from '@shared/types';

const cardsDir = resolve(process.cwd(), 'fixtures', 'cards');

function readFixture(name: string): FactCard {
  return JSON.parse(readFileSync(join(cardsDir, `${name}.json`), 'utf8')) as FactCard;
}

describe('CardStore', () => {
  let store: CardStore;

  beforeEach(() => {
    store = new CardStore(resetDbForTest());
  });

  afterEach(() => {
    closeDb();
  });

  it('loads all four public fact-card fixtures and exposes the latest active version', () => {
    const seeded = store.seedFromDirectory(cardsDir);

    expect(seeded).toHaveLength(4);
    expect(store.listActive().map((card) => card.drug_id)).toEqual([
      'aducanumab',
      'donanemab',
      'lecanemab',
      'memantine',
    ]);
    expect(store.getById('lecanemab')?.payload.drug_name).toContain('Lecanemab');
    expect(store.getById('lecanemab')?.isExpired).toBe(true);
  });

  it('validates required fields and rejects malformed URLs', () => {
    const valid = readFixture('lecanemab');
    expect(FactCardSchema.parse(valid)).toEqual(valid);

    const { payload: _payload, ...withoutPayload } = valid;
    expect(() => store.validateSchema(withoutPayload)).toThrow();

    expect(() =>
      store.validateSchema({ ...valid, fda_label_url: 'ftp://untrusted.example/label.pdf' }),
    ).toThrow(/URL must use http or https/);

    expect(() =>
      store.validateSchema({
        ...valid,
        payload: { ...valid.payload, mmse_required: { min: 31, max: 30 } },
      }),
    ).toThrow();
  });

  it('marks a card expired only after updated_at plus ttl_days', () => {
    const card = readFixture('memantine');
    const expiresAt = new Date(
      new Date(card.updated_at).getTime() + card.ttl_days * 24 * 60 * 60 * 1000,
    );
    const beforeExpiry = new Date(expiresAt.getTime() - 1);

    expect(store.checkTtl(card, beforeExpiry)).toBe(false);
    expect(store.checkTtl(card, expiresAt)).toBe(true);
  });

  it('treats an unparseable updated_at as immediately expired (defensive)', () => {
    const card = {
      ...readFixture('memantine'),
      updated_at: 'not-a-date',
    } as unknown as FactCard;
    expect(store.checkTtl(card)).toBe(true);
  });

  it('keeps versions as immutable rows and requires monotonic version numbers', () => {
    const original = readFixture('lecanemab');
    store.insert(original);

    const next = {
      ...original,
      version: 2,
      updated_at: '2026-02-01T00:00:00.000Z',
      payload: { ...original.payload, disclaimer: 'v2：请以最新公开资料复核。' },
    } satisfies FactCard;
    store.insert(next);

    expect(store.getById('lecanemab')?.version).toBe(2);
    expect(() => store.insert(original)).toThrow(/version must increase/i);
  });

  it('rejects an equal version number on insert (strict monotonicity)', () => {
    const original = readFixture('lecanemab');
    store.insert(original);

    // Same version is rejected even when other fields differ.
    expect(() =>
      store.insert({
        ...original,
        payload: { ...original.payload, disclaimer: 'same version' },
      }),
    ).toThrow(/version must increase/i);
  });

  it('rejects a lower version number when a newer one is stored', () => {
    const original = readFixture('lecanemab');
    store.insert({ ...original, version: 5 });
    expect(() => store.insert({ ...original, version: 3 })).toThrow(/version must increase/i);
  });

  it('can deactivate a version without deleting its audit-preserving row', () => {
    const original = readFixture('donanemab');
    store.insert(original);

    expect(store.deactivate('donanemab', 1)).toBe(true);
    expect(store.getById('donanemab')).toBeNull();
    expect(store.getById('donanemab', 1)?.is_active).toBe(false);
  });

  it('deactivates all active versions when called without a specific version', () => {
    const base = readFixture('lecanemab');
    store.insert({ ...base, version: 1 });
    store.insert({ ...base, version: 2, updated_at: '2026-02-01T00:00:00.000Z' });
    store.insert({ ...base, version: 3, updated_at: '2026-03-01T00:00:00.000Z' });

    expect(store.deactivate('lecanemab')).toBe(true);
    expect(store.getById('lecanemab')).toBeNull();
    // All three rows still exist with is_active = false (audit trail preserved).
    expect(store.getById('lecanemab', 1)?.is_active).toBe(false);
    expect(store.getById('lecanemab', 2)?.is_active).toBe(false);
    expect(store.getById('lecanemab', 3)?.is_active).toBe(false);
  });

  it('returns null from getById for unknown drug_id', () => {
    expect(store.getById('does-not-exist')).toBeNull();
  });

  it('returns the requested version when getById is given an explicit version', () => {
    const base = readFixture('memantine');
    store.insert({ ...base, version: 1 });
    store.insert({ ...base, version: 2, updated_at: '2026-02-01T00:00:00.000Z' });

    expect(store.getById('memantine', 1)?.version).toBe(1);
    expect(store.getById('memantine', 2)?.version).toBe(2);
    expect(store.getById('memantine', 99)).toBeNull();
  });

  it('insert returns the StoredFactCard with isExpired computed against the lookup time', () => {
    // Build a card whose TTL has not yet elapsed relative to "now".
    const fresh: FactCard = {
      ...readFixture('memantine'),
      updated_at: new Date(Date.now() - 1000).toISOString(),
      ttl_days: 365,
    };
    const inserted = store.insert(fresh);
    expect(inserted.drug_id).toBe('memantine');
    expect(inserted.version).toBe(fresh.version);
    expect(inserted.isExpired).toBe(false);

    // Build a card whose TTL has already elapsed relative to "now".
    const stale: FactCard = {
      ...readFixture('memantine'),
      updated_at: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString(),
      ttl_days: 365,
    };
    const staleStore = new CardStore(resetDbForTest());
    const insertedLater = staleStore.insert(stale);
    expect(insertedLater.isExpired).toBe(true);
  });

  it('seedFromDirectory is idempotent — re-seeding does not duplicate or overwrite', () => {
    store.seedFromDirectory(cardsDir);
    const firstList = store.listActive();

    store.seedFromDirectory(cardsDir);
    const secondList = store.listActive();

    expect(secondList).toHaveLength(firstList.length);
    expect(secondList.map((card) => card.drug_id)).toEqual(firstList.map((card) => card.drug_id));
  });

  it('listActive returns only active (is_active = true) versions after deactivation', () => {
    store.seedFromDirectory(cardsDir);
    expect(store.listActive()).toHaveLength(4);

    store.deactivate('lecanemab');
    const afterDeactivate = store.listActive().map((card) => card.drug_id);
    expect(afterDeactivate).not.toContain('lecanemab');
    expect(afterDeactivate).toHaveLength(3);
  });

  it('seedFromDirectory skips empty directories cleanly', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'cards-empty-'));
    expect(store.seedFromDirectory(emptyDir)).toEqual([]);
  });

  it('seedFromDirectory rejects malformed JSON files via schema validation', () => {
    const badDir = mkdtempSync(join(tmpdir(), 'cards-bad-'));
    writeFileSync(
      join(badDir, 'bad.json'),
      JSON.stringify({ drug_id: 'NOT_VALID_UPPER', version: 1 }),
    );
    expect(() => store.seedFromDirectory(badDir)).toThrow();
  });

  it('rejects invalid drug_id formats at the schema layer', () => {
    const base = readFixture('lecanemab');
    expect(() =>
      store.validateSchema({ ...base, drug_id: 'INVALID UPPER AND SPACES' }),
    ).toThrow();
    expect(() => store.validateSchema({ ...base, drug_id: '' })).toThrow();
  });

  it('rejects invalid fda_status and cms_status enum values', () => {
    const base = readFixture('lecanemab');
    expect(() => store.validateSchema({ ...base, fda_status: 'unapproved' as never })).toThrow();
    expect(() =>
      store.validateSchema({ ...base, cms_status: 'covered_universally' as never }),
    ).toThrow();
  });

  it('rejects non-positive ttl_days and unparseable updated_at', () => {
    const base = readFixture('lecanemab');
    expect(() => store.validateSchema({ ...base, ttl_days: 0 })).toThrow();
    expect(() => store.validateSchema({ ...base, ttl_days: -1 })).toThrow();
    expect(() =>
      store.validateSchema({ ...base, updated_at: '2025-01-15' }),
    ).toThrow();
  });

  it('rejects unknown extra fields via strict object schema', () => {
    const base = readFixture('lecanemab');
    expect(() =>
      store.validateSchema({ ...base, mystery_field: 'should not pass' } as never),
    ).toThrow();
    expect(() =>
      store.validateSchema({
        ...base,
        payload: { ...base.payload, extra: 'no-no' } as never,
      }),
    ).toThrow();
  });

  it('uses the drug_id index for lookups (EXPLAIN QUERY PLAN shows index usage)', () => {
    const base = readFixture('lecanemab');
    store.insert(base);

    // Inspect raw query plan via better-sqlite3 — verify the prepared select uses the drug_id index.
    const db = (store as unknown as { db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).db;
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM fact_cards WHERE drug_id = ? AND is_active = 1 ORDER BY version DESC LIMIT 1`,
      )
      .all('lecanemab') as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join(' | ');
    expect(planText).toMatch(/idx_fact_cards_drug_id|USING INDEX/i);
  });

  it('is concurrency-safe on (drug_id, version) primary key — duplicate insert throws', () => {
    const base = readFixture('memantine');
    store.insert(base);

    // better-sqlite3 is synchronous; "concurrent" here means two callers racing through
    // the same store. The second insert on the same primary key must fail loudly.
    expect(() => store.insert({ ...base, version: base.version })).toThrow();
  });
});