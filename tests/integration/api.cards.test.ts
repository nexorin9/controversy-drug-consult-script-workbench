/**
 * Cards API integration test
 *
 * 覆盖：
 *   - GET /api/v1/cards → 200 + count=4 + cards 包含 lecanemab / donanemab / aducanumab / memantine
 *   - GET /api/v1/cards/lecanemab → 200 + 完整 fact card + isExpired 字段存在
 *   - GET /api/v1/cards/unknown → 404 + error=not_found
 *   - GET /api/v1/cards/INVALID → 400 + error=invalid_drug_id（kebab-case 校验）
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/backend/server.js';
import { CardStore } from '../../src/backend/services/card_store.js';
import { closeDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { resolve } from 'node:path';
import type { FactCard } from '../../src/shared/types.js';

const CARDS_DIR = resolve(process.cwd(), 'fixtures', 'cards');

describe('Cards API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    resetDbForTest();
    const store = new CardStore();
    store.seedFromDirectory(CARDS_DIR);
    app = await buildServer({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  it('GET /api/v1/cards returns 4 seeded fact cards with isExpired', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/cards' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(4);
    expect(Array.isArray(body.cards)).toBe(true);
    const drugIds = body.cards.map((c: FactCard) => c.drug_id).sort();
    expect(drugIds).toEqual(['aducanumab', 'donanemab', 'lecanemab', 'memantine']);

    for (const card of body.cards as FactCard[]) {
      expect(card.drug_id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(card.version).toBeGreaterThanOrEqual(1);
      expect(card.fda_label_url).toMatch(/^https?:\/\//);
      expect(card.cms_ncd_url).toMatch(/^https?:\/\//);
      expect(card.payload.drug_name).toBeTruthy();
      expect(card.payload.mmse_required.min).toBeGreaterThanOrEqual(0);
      expect(card.payload.mmse_required.max).toBeLessThanOrEqual(30);
      // isExpired 字段由 card_store 计算后加入；lecanemab/memantine 等 fixture 因 today > updated_at+ttl 可能为 true
      expect(typeof (card as FactCard & { isExpired: boolean }).isExpired).toBe('boolean');
    }
  });

  it('GET /api/v1/cards/lecanemab returns detail with payload', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cards/lecanemab',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.drug_id).toBe('lecanemab');
    expect(body.payload.drug_name).toContain('Lecanemab');
    expect(body.payload.indication).toBeTruthy();
    expect(body.payload.monthly_cost_usd_estimate).toBeGreaterThan(0);
    expect(typeof body.isExpired).toBe('boolean');
  });

  it('GET /api/v1/cards/unknown returns 404', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cards/unknown',
    });
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.error).toBe('not_found');
    expect(body.drug_id).toBe('unknown');
  });

  it('GET /api/v1/cards/INVALID returns 400 (kebab-case validation)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cards/INVALID',
    });
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error).toBe('invalid_drug_id');
  });

  it('GET /api/v1/cards/donanemab returns the donanemab card', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/cards/donanemab',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.drug_id).toBe('donanemab');
    expect(body.payload.drug_name).toBeTruthy();
    expect(body.fda_status).toMatch(/accelerated_approval|approved|withdrawn/);
    expect(body.cms_status).toMatch(/covered_with_conditions|not_covered|local_only/);
  });
});