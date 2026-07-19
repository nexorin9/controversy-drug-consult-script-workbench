/**
 * Health endpoints integration test
 *
 * 覆盖：
 *   - GET /health → 200 + status=ok + 含 uptime / node_version / timestamp
 *   - GET /ready  → 200 + status=ready + db=ok（基于内存 db，已 seed 4 张 fixture）
 *   - GET /metrics → 200 + text/plain + 含 bff_* 指标
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/backend/server.js';
import { CardStore } from '../../src/backend/services/card_store.js';
import { closeDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { resolve } from 'node:path';

const CARDS_DIR = resolve(process.cwd(), 'fixtures', 'cards');

describe('Health endpoints', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    // 切到内存 db 并 seed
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

  it('GET /health returns liveness with uptime and timestamp', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptime_seconds).toBe('number');
    expect(body.uptime_seconds).toBeGreaterThanOrEqual(0);
    expect(body.node_version).toMatch(/^v\d+\./);
    expect(typeof body.timestamp).toBe('string');
    expect(() => new Date(body.timestamp).toISOString()).not.toThrow();
  });

  it('GET /ready returns readiness and DB is reachable', async () => {
    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('ready');
    expect(body.db).toBe('ok');
  });

  it('GET /metrics returns Prometheus text with bff_* metrics', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    const text = response.body;
    expect(text).toContain('bff_db_up');
    expect(text).toContain('bff_http_requests_total');
    expect(text).toContain('bff_fact_cards_total');
  });

  it('GET /docs renders Swagger UI HTML', async () => {
    const response = await app.inject({ method: 'GET', url: '/docs/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toMatch(/swagger/i);
  });

  it('GET /docs/json returns the OpenAPI spec', async () => {
    const response = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.statusCode).toBe(200);
    const spec = response.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toContain('Controversy Drug');
    expect(spec.paths['/api/v1/cards']).toBeDefined();
    expect(spec.paths['/api/v1/cards/{id}']).toBeDefined();
  });
});