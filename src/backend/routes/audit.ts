/**
 * /api/v1/audit/events 路由（task 12）
 *
 * 供医务处 / 内审 / 飞检查阅拦截事件与导出审计事件。
 *
 *   GET /api/v1/audit/events?drug_id=&type=&actor=&since=&until=&limit=&offset=
 *
 *   - drug_id : 可选，限定到某张事实卡
 *   - type    : 可选，event_type 精确匹配（boundary_breach / export_signed / card_loaded / script_generated）
 *   - actor   : 可选，actor 前缀匹配
 *   - since   : 可选，ISO 8601 时间下限（>= since）
 *   - until   : 可选，ISO 8601 时间上限（<= until）
 *   - limit   : 可选，分页大小（默认 = AUDIT_DEFAULT_PAGE_SIZE，上限 = AUDIT_MAX_PAGE_SIZE）
 *   - offset  : 可选，分页偏移
 *
 * 返回：
 *   {
 *     count: <本次返回条数>,
 *     total: <过滤后总条数>,
 *     limit, offset,
 *     events: [ { id, ts, event_type, drug_id, sentence_id, actor, detail }, ... ]
 *   }
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getDb } from '../services/db_client.js';
import { getConfig } from '../config/index.js';

const QuerySchema = z
  .object({
    drug_id: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    type: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional(),
    actor: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional(),
    since: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional(),
    until: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional(),
    limit: z.coerce.number().int().positive().optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

export interface AuditEventRow {
  id: number;
  ts: string;
  event_type: string;
  drug_id: string | null;
  sentence_id: string | null;
  actor: string;
  detail: string;
}

interface AuditListResponse {
  count: number;
  total: number;
  limit: number;
  offset: number;
  events: Array<Omit<AuditEventRow, 'detail'> & { detail: unknown }>;
}

export function registerAuditRoutes(app: FastifyInstance): void {
  app.get('/api/v1/audit/events', async (request, reply) => {
    const parsed = QuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_query',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    const cfg = getConfig();
    const limit = Math.min(
      parsed.data.limit ?? cfg.auditDefaultPageSize,
      cfg.auditMaxPageSize,
    );
    const offset = parsed.data.offset ?? 0;

    // 拼接 WHERE 子句
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (parsed.data.drug_id) {
      where.push('drug_id = @drug_id');
      params.drug_id = parsed.data.drug_id;
    }
    if (parsed.data.type) {
      where.push('event_type = @type');
      params.type = parsed.data.type;
    }
    if (parsed.data.actor) {
      where.push('actor LIKE @actor');
      params.actor = `${parsed.data.actor}%`;
    }
    if (parsed.data.since) {
      where.push('ts >= @since');
      params.since = parsed.data.since;
    }
    if (parsed.data.until) {
      where.push('ts <= @until');
      params.until = parsed.data.until;
    }
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;

    try {
      const db = getDb();
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS n FROM audit_events ${whereSql}`)
        .get(params) as { n: number };
      const rows = db
        .prepare(
          `SELECT id, ts, event_type, drug_id, sentence_id, actor, detail
           FROM audit_events
           ${whereSql}
           ORDER BY ts DESC, id DESC
           LIMIT @limit OFFSET @offset`,
        )
        .all({ ...params, limit, offset }) as AuditEventRow[];

      const events = rows.map((row) => {
        let detail: unknown = {};
        try {
          detail = JSON.parse(row.detail);
        } catch {
          detail = { _raw: row.detail };
        }
        return {
          id: row.id,
          ts: row.ts,
          event_type: row.event_type,
          drug_id: row.drug_id,
          sentence_id: row.sentence_id,
          actor: row.actor,
          detail,
        };
      });

      const body: AuditListResponse = {
        count: events.length,
        total: totalRow?.n ?? 0,
        limit,
        offset,
        events,
      };
      return reply.code(200).send(body);
    } catch (error) {
      request.log.error({ err: error }, 'audit query failed');
      return reply.code(500).send({
        error: 'audit_query_failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}