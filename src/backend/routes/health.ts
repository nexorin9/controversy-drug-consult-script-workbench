/**
 * 健康检查 / 探针端点
 *
 * - GET /health  : liveness（进程是否存活）— 不依赖 DB
 * - GET /ready   : readiness（DB 是否就绪）— 触发 SQLite SELECT 1
 * - GET /metrics : 进程级 + HTTP 计数指标（Prom 文本格式），便于本地抓取
 *
 * 不需要鉴权（dev/prod 探针系统都要可访问）；后续若需暴露公网可加防火墙层。
 */

import type { FastifyInstance } from 'fastify';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';
import { getDb } from '../services/db_client.js';

const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'bff_' });

const httpRequestsTotal = new Counter({
  name: 'bff_http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [registry],
});

const dbUp = new Gauge({
  name: 'bff_db_up',
  help: '1 if SQLite reachable, 0 otherwise',
  registers: [registry],
});

const cardsTotal = new Gauge({
  name: 'bff_fact_cards_total',
  help: 'Total active fact cards in DB',
  registers: [registry],
});

export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/health', async (_request, reply) => {
    httpRequestsTotal.inc({ method: 'GET', route: '/health', status: 200 });
    return reply.code(200).send({
      status: 'ok',
      uptime_seconds: Math.round(process.uptime()),
      node_version: process.version,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', async (_request, reply) => {
    try {
      const row = getDb().prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      const ok = row?.ok === 1;
      dbUp.set(ok ? 1 : 0);
      httpRequestsTotal.inc({ method: 'GET', route: '/ready', status: ok ? 200 : 503 });
      if (!ok) {
        return reply.code(503).send({ status: 'not_ready', db: 'unexpected_row' });
      }
      return reply.code(200).send({ status: 'ready', db: 'ok' });
    } catch (error) {
      dbUp.set(0);
      httpRequestsTotal.inc({ method: 'GET', route: '/ready', status: 503 });
      _request.log.error({ err: error }, 'readiness check failed');
      return reply.code(503).send({
        status: 'not_ready',
        db: 'unreachable',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/metrics', async (_request, reply) => {
    httpRequestsTotal.inc({ method: 'GET', route: '/metrics', status: 200 });
    reply.header('Content-Type', registry.contentType);
    return reply.send(await registry.metrics());
  });

  // 在每个请求后更新 http_requests_total（用于方法/路由维度计数）
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url ?? request.url;
    httpRequestsTotal.inc({
      method: request.method,
      route,
      status: String(reply.statusCode),
    });
  });

  // 在 /ready 之外也能顺手刷新 fact_cards_total
  app.addHook('onReady', async () => {
    try {
      const row = getDb()
        .prepare('SELECT COUNT(*) AS n FROM fact_cards WHERE is_active = 1')
        .get() as { n: number };
      cardsTotal.set(row?.n ?? 0);
    } catch {
      cardsTotal.set(0);
    }
  });
}