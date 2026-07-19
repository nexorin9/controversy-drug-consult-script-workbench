/**
 * /api/v1/cards 路由
 *
 * - GET /api/v1/cards       → 列出所有 is_active=1 的事实卡（最新 version），含 isExpired
 * - GET /api/v1/cards/:id    → 单张事实卡详情（默认最新 active version），含 isExpired
 *
 * 不渲染 patient 相关信息；不返回任何 PHI。
 * 鉴权走 apiKeyHook（在 server.ts 注册为 onRequest hook）。
 */

import type { FastifyInstance } from 'fastify';
import { CardStore } from '../services/card_store.js';

export function registerCardRoutes(app: FastifyInstance): void {
  const store = new CardStore();

  app.get('/api/v1/cards', async (_request, reply) => {
    const cards = store.listActive();
    return reply.code(200).send({
      count: cards.length,
      cards,
    });
  });

  app.get<{ Params: { id: string } }>('/api/v1/cards/:id', async (request, reply) => {
    const drugId = request.params.id;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(drugId)) {
      return reply.code(400).send({
        error: 'invalid_drug_id',
        message: 'drug_id must be lowercase kebab-case',
      });
    }
    const card = store.getById(drugId);
    if (card === null) {
      return reply.code(404).send({
        error: 'not_found',
        drug_id: drugId,
      });
    }
    return reply.code(200).send(card);
  });
}