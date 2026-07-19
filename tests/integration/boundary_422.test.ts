/**
 * Integration test for task 36 — BoundaryBreachError → HTTP 422 mapping at the
 * Fastify setErrorHandler layer.
 *
 * Why a separate file (not extending api.scripts.test.ts)?
 *
 *   The existing `api.scripts.test.ts` already verifies that
 *   `POST /api/v1/scripts/generate` returns 422 when the boundary guard flags
 *   a generated draft. That test exercises the **route-level try/catch** in
 *   `routes/scripts.ts` (it catches the orchestrator-thrown
 *   `ScriptGenerationError(code='boundary_breach', 422)`).
 *
 *   This file verifies the **defense-in-depth** layer: `BoundaryBreachError`
 *   thrown from any code path (including ones without a route-local
 *   try/catch) is still normalised to HTTP 422 by the Fastify
 *   `setErrorHandler` registered in `server.ts`. The two layers must agree
 *   on the body shape so the SPA can rely on a single parser.
 *
 * Boundary contract verified here:
 *   - `error: 'boundary_breach'`
 *   - `message: <BoundaryBreachError.message>`
 *   - `breaches: BoundaryBreach[]` (each item: type / sentence_id / step_id /
 *      order / matched / pattern_index / rule_intent — fully serialisable)
 *
 * The "post 建议尝试 sentence" requirement from task 36 steps[2] is satisfied
 * via the test-only `/api/v1/_testing/boundary-echo-throw` route that the
 * integration setup registers via `buildServer({ testRoutes })`.
 */

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/backend/server.js';
import { BoundaryBreachError } from '../../src/backend/errors.js';
import { closeDb, getDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { check as checkBoundary } from '../../src/backend/services/boundary_guard.js';
import type { BoundaryBreach } from '../../src/shared/types.js';

const SAMPLE_BREACHES: BoundaryBreach[] = [
  {
    type: 'no_treatment_advice',
    rule_intent: '禁止给出诊疗建议',
    sentence_id: 'mechanism#2',
    step_id: 'mechanism',
    order: 2,
    matched: '建议尝试该药',
    pattern_index: 0,
  },
  {
    type: 'no_dosage',
    rule_intent: '禁止给出剂量或频次',
    sentence_id: 'monitoring#4',
    step_id: 'monitoring',
    order: 4,
    matched: '每次 10 mg',
    pattern_index: 1,
  },
];

describe('BoundaryBreachError → 422 mapping (task 36)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    resetDbForTest();

    // 注入两个测试路由：
    //   1) /api/v1/_testing/throw  —— 直接抛 BoundaryBreachError(SAMPLE_BREACHES)
    //   2) /api/v1/_testing/throw-empty  —— 抛空 breaches 的 BoundaryBreachError
    //   3) /api/v1/_testing/throw-other  —— 抛一个非 BoundaryBreachError，确认
    //      全局错误处理仍然默认走 Fastify 的回退，不被错误地映射成 422
    app = await buildServer({
      logger: false,
      testRoutes: (a) => {
        a.post('/api/v1/_testing/throw', async () => {
          throw new BoundaryBreachError(
            SAMPLE_BREACHES,
            '建议尝试该药——integrated throw smoke',
          );
        });

        a.post('/api/v1/_testing/throw-empty', async () => {
          throw new BoundaryBreachError([]);
        });

        a.post('/api/v1/_testing/throw-other', async () => {
          // 故意构造一个非 BoundaryBreachError 的“请求错误”，应走默认回退
          const err: Error & { statusCode?: number } = new Error(
            'synthetic non-boundary error',
          );
          err.statusCode = 418;
          throw err;
        });

        a.post('/api/v1/_testing/run-boundary-check', async () => {
          // 给定一组合规 + 一句含「建议尝试」的句子，service 返回 breaches，
          // route 用 BoundaryBreachError 抛出，验证最终 422 + breaches 数组。
          const sentences = [
            {
              step_id: 'opening' as const,
              order: 1,
              text: '本次核对公开事实卡资料，不含诊疗建议。',
            },
            {
              step_id: 'mechanism' as const,
              order: 2,
              text: '该药作用机制简述如下，建议尝试该药能帮助您改善症状。',
            },
            {
              step_id: 'closing' as const,
              order: 5,
              text: '本稿仅作资料整理，不构成最终治疗决定。',
            },
          ];
          const result = checkBoundary(sentences, { skipAudit: true });
          if (!result.clean) {
            throw new BoundaryBreachError(result.breaches);
          }
          return { ok: true };
        });
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  it('returns 422 with a boundary_breach body when a route throws BoundaryBreachError directly', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/_testing/throw',
      payload: {},
    });

    expect(response.statusCode).toBe(422);
    const body = response.json();
    expect(body.error).toBe('boundary_breach');
    expect(typeof body.message).toBe('string');
    expect(body.message).toContain('建议尝试该药');
    expect(Array.isArray(body.breaches)).toBe(true);
    expect(body.breaches).toHaveLength(2);

    // 第一条 breach 字段齐全，与 5 段脚手架 editor 红框定位同口径
    expect(body.breaches[0]).toMatchObject({
      type: 'no_treatment_advice',
      sentence_id: 'mechanism#2',
      step_id: 'mechanism',
      order: 2,
      matched: '建议尝试该药',
      pattern_index: 0,
      rule_intent: '禁止给出诊疗建议',
    });
    expect(body.breaches[1]).toMatchObject({
      type: 'no_dosage',
      sentence_id: 'monitoring#4',
      matched: '每次 10 mg',
    });
  });

  it('returns 422 even when the breaches array is empty (defensive contract)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/_testing/throw-empty',
      payload: {},
    });

    // 即使 breaches=[]，错误类型本身仍是 boundary_breach，HTTP 状态码固定 422
    expect(response.statusCode).toBe(422);
    const body = response.json();
    expect(body.error).toBe('boundary_breach');
    expect(body.breaches).toEqual([]);
  });

  it('does NOT remap non-BoundaryBreachError to 422 (the global handler defers to the original statusCode)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/_testing/throw-other',
      payload: {},
    });

    // 非 boundary 错误应走默认回退：保留原 statusCode（这里手动设了 418）
    expect(response.statusCode).toBe(418);
    const body = response.json();
    expect(body.error).not.toBe('boundary_breach');
    // message 透传
    expect(body.message).toBe('synthetic non-boundary error');
  });

  it('integrates boundary_guard.check() with BoundaryBreachError throw for a sentence containing 建议尝试', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/_testing/run-boundary-check',
      payload: {},
    });

    expect(response.statusCode).toBe(422);
    const body = response.json();
    expect(body.error).toBe('boundary_breach');
    expect(body.breaches.length).toBeGreaterThanOrEqual(1);

    // 必须在 breaches 数组里找到含「建议尝试」的那一条——
    // boundary_guard 把 m[0]（正则实际命中片段）放入 matched，
    // 所以匹配的是「建议尝试」（rule 1 pattern: /建议(你|您|患者)?(尝试|...)/）。
    const suggestionBreach = body.breaches.find(
      (b: BoundaryBreach) => b.matched.includes('建议尝试'),
    );
    expect(suggestionBreach).toBeDefined();
    expect(suggestionBreach!.type).toBe('no_treatment_advice');
    expect(suggestionBreach!.sentence_id).toBe('mechanism#2');
    expect(suggestionBreach!.step_id).toBe('mechanism');
    expect(suggestionBreach!.order).toBe(2);

    // skipAudit=true 让 boundary_guard 不写审计行（避免污染其他测试的 audit 计数）
    const auditCount = (getDb()
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'boundary_breach'")
      .get() as { n: number }).n;
    expect(auditCount).toBe(0);
  });

  it('BoundaryBreachError carries expected shape and ESM instanceof works', () => {
    const err = new BoundaryBreachError(SAMPLE_BREACHES, 'hello');
    expect(err.name).toBe('BoundaryBreachError');
    expect(err.statusCode).toBe(422);
    expect(err.errorCode).toBe('boundary_breach');
    expect(err.breaches).toBe(SAMPLE_BREACHES);
    expect(err.message).toBe('hello');
    expect(err instanceof BoundaryBreachError).toBe(true);
    expect(err instanceof Error).toBe(true);
    expect(BoundaryBreachError.isBoundaryBreachError(err)).toBe(true);

    // 经过 JSON 序列化 / 反序列化会丢失原型链；但 isBoundaryBreachError 验证
    // 我们只关心产生方侧的 instanceof，而非跨进程的相等性
    const notBreach = new Error('not a breach');
    expect(BoundaryBreachError.isBoundaryBreachError(notBreach)).toBe(false);
  });

  it('failure in /api/v1/_testing/throw does NOT leak server stack to the response body', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/_testing/throw',
      payload: {},
    });
    expect(response.statusCode).toBe(422);
    const body = response.json();

    // 反拟真：boundary 错误响应里不应包含 stack / 异常实现细节；
    // 只暴露 {error, message, breaches} 三个字段。
    expect(Object.keys(body).sort()).toEqual(['breaches', 'error', 'message']);
    expect(typeof body.message).toBe('string');
    // 既不应包含 Error 类名，也不应包含文件路径
    expect(body.message).not.toMatch(/\.ts:\d+/);
    expect(body.error).not.toContain('Error');
  });
});
