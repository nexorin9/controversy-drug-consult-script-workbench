/**
 * Audit API integration test（task 12）
 *
 * 覆盖：
 *   - GET /api/v1/audit/events 返回最近写入的 3 条 boundary_breach 事件
 *   - GET /api/v1/audit/events?drug_id=lecanemab 过滤正确
 *   - GET /api/v1/audit/events?type=export_signed 过滤正确
 *   - GET /api/v1/audit/events?limit=2&offset=0 分页正确
 *   - GET /api/v1/audit/events?since= 时间过滤正确
 *   - GET /api/v1/audit/events?actor= actor 前缀匹配
 *   - GET /api/v1/audit/events 非法 drug_id 返回 400
 *   - GET /api/v1/audit/events 事件按 ts DESC 排序
 *   - GET /api/v1/audit/events 空表返回 0 条
 *
 * 测试用例的样本句经过精心挑选，确保每句只触发单条规则 1 次：
 *   - "建议您服用本药。"      → Rule 1 (建议您服用)        1 breach
 *   - "剂量为 10mg。"         → Rule 2 (数字+单位 mg)       1 breach
 *   - "我作为医生。"          → Rule 3 (我作为医生)         1 breach
 *   - "you should take it."   → Rule 1 EN (you should take) 1 breach
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/backend/server.js';
import { closeDb, getDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { check } from '../../src/backend/services/boundary_guard.js';
import { exportScript } from '../../src/backend/services/export_service.js';
import type { FactCard, ScriptSentence } from '../../src/shared/types.js';

function makeFactCard(): FactCard {
  return {
    drug_id: 'lecanemab',
    version: 1,
    fda_label_url: 'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf',
    cms_ncd_url: 'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=388',
    fda_status: 'accelerated_approval',
    cms_status: 'covered_with_conditions',
    updated_at: '2026-01-01T00:00:00Z',
    ttl_days: 180,
    payload: {
      drug_name: 'Lecanemab (Leqembi)',
      indication: '早期阿尔茨海默病',
      mmse_required: { min: 22, max: 30 },
      mri_monitoring: { frequency: '每 4 周 1 次', interval_weeks: 4 },
      adverse_events: { aria_e: 'ARIA-E', aria_h: 'ARIA-H', other: [] },
      monthly_cost_usd_estimate: 26000,
      alternative_drug: 'Donanemab / 美金刚',
      disclaimer: '本卡仅作脚手架用。',
    },
  };
}

function makeSentence(
  stepId: string,
  order: number,
  text: string,
  sourceId: string,
): ScriptSentence {
  return {
    step_id: stepId as ScriptSentence['step_id'],
    order,
    dept_variant: 'neurology',
    text,
    source_id: sourceId,
    source_field: sourceId,
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  };
}

describe('Audit API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    resetDbForTest();
    app = await buildServer({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  beforeEach(() => {
    // 清空 audit_events，避免跨用例串扰
    getDb().prepare('DELETE FROM audit_events').run();
  });

  it('GET /api/v1/audit/events returns empty list when no events', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/audit/events' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(0);
    expect(body.total).toBe(0);
    expect(body.events).toEqual([]);
    expect(body.limit).toBeGreaterThan(0);
    expect(body.offset).toBe(0);
  });

  it('GET /api/v1/audit/events returns 3 boundary_breach events after guard fires', async () => {
    // 3 个不同规则的明确越界，每句恰好触发 1 条
    check(
      [makeSentence('opening', 1, '建议您服用本药。', 'drug_name')],
      { drugId: 'lecanemab' },
    );
    check(
      [makeSentence('mechanism', 2, '剂量为 10mg。', 'drug_name')],
      { drugId: 'lecanemab' },
    );
    check(
      [makeSentence('coverage', 3, '我作为医生。', 'drug_name')],
      { drugId: 'lecanemab' },
    );

    const response = await app.inject({ method: 'GET', url: '/api/v1/audit/events' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(3);
    expect(body.total).toBe(3);
    expect(body.events.length).toBe(3);
    expect(body.events.every((e: { event_type: string }) => e.event_type === 'boundary_breach')).toBe(true);
    expect(body.events.every((e: { drug_id: string | null }) => e.drug_id === 'lecanemab')).toBe(true);
    expect(body.events[0].detail).toHaveProperty('type');
    expect(body.events[0].detail).toHaveProperty('intent');
    expect(body.events[0].detail).toHaveProperty('matched');
  });

  it('GET /api/v1/audit/events?drug_id=lecanemab filters by drug_id', async () => {
    // 每句 1 breach，且跨 lecanemab / memantine
    check(
      [makeSentence('opening', 1, 'you should take it.', 'drug_name')],
      { drugId: 'lecanemab' },
    );
    check(
      [makeSentence('opening', 1, '我作为医生。', 'drug_name')],
      { drugId: 'memantine' },
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?drug_id=lecanemab',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(1);
    expect(body.events[0].drug_id).toBe('lecanemab');
    expect(body.events[0].detail.matched).toContain('you should take');
  });

  it('GET /api/v1/audit/events?type=export_signed returns export events only', async () => {
    // 触发 1 个 breach + 1 个 export_signed
    check(
      [makeSentence('opening', 1, '建议您服用本药。', 'drug_name')],
      { drugId: 'lecanemab' },
    );

    const sentences: ScriptSentence[] = [
      makeSentence('opening', 1, '本药为 lecanemab。', 'drug_name'),
      makeSentence('mechanism', 2, '机制说明。', 'indication'),
      makeSentence('coverage', 3, '报销说明。', 'cms_status'),
      makeSentence('monitoring', 4, '监测说明。', 'mri_monitoring'),
      makeSentence('closing', 5, '结尾说明。', 'disclaimer'),
    ];
    exportScript(
      {
        sentences,
        doctor_edits: {},
        fact_card: makeFactCard(),
        template_version: 'v1.0.0',
        model_version: 'qwen2.5:7b',
      },
      'markdown',
      getDb(),
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?type=export_signed',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(1);
    expect(body.events[0].event_type).toBe('export_signed');
    expect(body.events[0].detail.format).toBe('markdown');
  });

  it('GET /api/v1/audit/events with limit + offset paginates correctly', async () => {
    // 5 条 breach（每条 1 句触发 1 规则）
    const violation = (i: number) =>
      makeSentence('opening', i + 1, '建议您服用本药。', 'drug_name');
    for (let i = 0; i < 5; i++) {
      check([violation(i)], { drugId: 'lecanemab' });
    }

    const page1 = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?limit=2&offset=0',
    });
    expect(page1.statusCode).toBe(200);
    const b1 = page1.json();
    expect(b1.count).toBe(2);
    expect(b1.total).toBe(5);
    expect(b1.limit).toBe(2);
    expect(b1.offset).toBe(0);

    const page2 = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?limit=2&offset=2',
    });
    const b2 = page2.json();
    expect(b2.count).toBe(2);
    expect(b2.offset).toBe(2);

    // 两页的 id 集合不重叠
    const ids1 = new Set(b1.events.map((e: { id: number }) => e.id));
    const ids2 = new Set(b2.events.map((e: { id: number }) => e.id));
    for (const id of ids2) {
      expect(ids1.has(id)).toBe(false);
    }
  });

  it('GET /api/v1/audit/events?since= filters by lower bound ts', async () => {
    check(
      [makeSentence('opening', 1, '建议您服用本药。', 'drug_name')],
      { drugId: 'lecanemab' },
    );

    // 取一个远在过去的时间点 → 1 条
    const before = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?since=2000-01-01T00:00:00Z',
    });
    expect(before.statusCode).toBe(200);
    expect(before.json().count).toBe(1);

    // 取一个远在未来的时间点 → 0 条
    const after = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?since=2999-01-01T00:00:00Z',
    });
    expect(after.statusCode).toBe(200);
    expect(after.json().count).toBe(0);
  });

  it('GET /api/v1/audit/events?actor= filters by actor prefix', async () => {
    check(
      [makeSentence('opening', 1, '建议您服用本药。', 'drug_name')],
      { drugId: 'lecanemab', actor: 'doctor_alice' },
    );
    check(
      [makeSentence('opening', 1, '剂量为 10mg。', 'drug_name')],
      { drugId: 'lecanemab', actor: 'doctor_bob' },
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?actor=doctor_alice',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(1);
    expect(body.events[0].actor).toBe('doctor_alice');
  });

  it('GET /api/v1/audit/events with invalid drug_id returns 400', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?drug_id=INVALID',
    });
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error).toBe('invalid_query');
  });

  it('GET /api/v1/audit/events returns events sorted by ts DESC', async () => {
    // 故意间隔一段时间写两条
    check(
      [makeSentence('opening', 1, '建议您服用本药。', 'drug_name')],
      { drugId: 'lecanemab' },
    );
    // 等 10ms 制造不同 ts
    await new Promise((resolve) => setTimeout(resolve, 10));
    check(
      [makeSentence('opening', 1, '剂量为 10mg。', 'drug_name')],
      { drugId: 'lecanemab' },
    );

    const response = await app.inject({ method: 'GET', url: '/api/v1/audit/events' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.count).toBe(2);
    // ts DESC：第二个写入的应该在前
    expect(new Date(body.events[0].ts).getTime()).toBeGreaterThanOrEqual(
      new Date(body.events[1].ts).getTime(),
    );
  });
});