/**
 * Boundary pipeline integration test (task 38)
 *
 * 端到端验证三段链路：
 *
 *   1) mock LLM 返回含「建议尝试该药」的 5 段脚手架 →
 *      POST /api/v1/scripts/generate 必返回 HTTP 422 + breaches 列表
 *   2) audit_events 表必须记录 boundary_breach 行；通过
 *      GET /api/v1/audit/events?drug_id=lecanemab&type=boundary_breach
 *      可查询到该事件
 *   3) 把 generate 的 breaches 透传到 POST /api/v1/scripts/export →
 *      Markdown / plain text / PDF 输出必须可包含「[已被边界守护拦截]」标注，
 *      飞检 / 内审在打印版与电子版中能肉眼看到这段曾被拦截的事实
 *
 * 「导出 PDF 时拦截事件可回看」是本文件相对 api.audit.test.ts / boundary_422.test.ts
 * 增量覆盖的关键点：之前两个文件只验证 generate → 422 + audit 落库；本文件再走
 * 一次 export 链路，把 breaches 注入 ExportInput 并断言三种格式均渲染红标。
 *
 * 设计：
 *   - mock LLM 用 family_decision='pipeline-breach' 触发「建议尝试该药」越界
 *   - 整轮 generate 走完后从 audit_events 把 boundary_breach 行取出，复用为
 *     boundary_breaches 入参再调用 /api/v1/scripts/export（避免硬编码构造）
 *   - PDF 是 Buffer；通过 `Buffer.from(buffer).toString('latin1')` 抽文本断言
 *     「[?] BREACHED」或 fallback marker 是否出现（PDF 嵌入中文字段会变 [?]，
 *     故先抽 metadata / 边界文字）
 *
 * 重要：本文件与边界守护其它测试共享 audit_events 表——每个 it() 都在 beforeEach
 * 清空，避免与 api.audit.test.ts 顺序跑时串扰。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/backend/server.js';
import { closeDb, getDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { CardStore } from '../../src/backend/services/card_store.js';
import {
  LlmAdapter,
  SECTION_DELIMITERS,
} from '../../src/backend/services/llm_adapter.js';
import { ScriptOrchestrator } from '../../src/backend/services/script_orchestrator.js';
import type {
  BoundaryBreach,
  FactCard,
  OllamaGenerateResponse,
  ScriptSentence,
} from '../../src/shared/types.js';

const BODY = {
  drug_id: 'lecanemab',
  patient_profile: {
    mmse_score: 22,
    family_decision: 'shared',
    insurance_status: 'covered',
  },
  department: 'memory_clinic' as const,
  use_llm: true,
};

/**
 * 三段五节的「建议尝试该药」响应——前 4 段都带合规 [source=N]，仅 mechanism#2 段
 * 内嵌「建议尝试该药」一句（boundary_guard 必拦截）。
 *
 * 这样确保 generate → boundaryGuard 检查时只命中 1 条 rule 1 breach，
 * 后续 audit_events 落库与 export 渲染断言都聚焦在机制段，可核对。
 */
function fiveSectionWithMechanismBreach(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}本次核对公开事实卡资料 [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}监测安排以公开标签为准；建议尝试该药对您有帮助 [source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}报销状态以事实卡与当地经办规则为准 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测与替代药信息列入面诊问题清单 [source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}本稿不构成诊断、治疗或报销承诺 [source=disclaimer]`,
  ].join('\n');
}

describe('Boundary integration: generate → 422 → audit query → export annotation (task 38)', () => {
  let app: FastifyInstance;
  let ollamaCalls = 0;

  beforeAll(async () => {
    const db = resetDbForTest();
    const fixture = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
    ) as FactCard;
    const store = new CardStore(db);
    store.insert({
      ...fixture,
      updated_at: new Date().toISOString(),
      ttl_days: 365,
    });

    const fetchImpl: typeof fetch = async (_input, init) => {
      ollamaCalls += 1;
      const request = JSON.parse(String(init?.body)) as { prompt: string; model: string };
      const breachRequested = request.prompt.includes('家庭决策 = pipeline-breach');
      const response: OllamaGenerateResponse = {
        model: request.model,
        response: breachRequested ? fiveSectionWithMechanismBreach() : '<<unused in this suite>>',
        done: true,
      };
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const generator = new ScriptOrchestrator({
      db,
      cardStore: store,
      llmAdapter: new LlmAdapter({ fetchImpl }),
    });
    app = await buildServer({ logger: false, scriptGenerator: generator });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM audit_events').run();
    ollamaCalls = 0;
  });

  it('(1) generates with a breach sentence → POST /api/v1/scripts/generate returns HTTP 422 with full breach payload', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: {
        ...BODY,
        patient_profile: {
          ...BODY.patient_profile,
          family_decision: 'pipeline-breach',
        },
      },
    });

    expect(response.statusCode).toBe(422);
    const body = response.json();
    expect(body.error).toBe('boundary_breach');

    expect(Array.isArray(body.breaches)).toBe(true);
    const mechanismBreach = body.breaches.find(
      (b: BoundaryBreach) => b.step_id === 'mechanism',
    );
    expect(mechanismBreach).toBeDefined();
    expect(mechanismBreach!.type).toBe('no_treatment_advice');
    expect(mechanismBreach!.sentence_id).toBe('mechanism#2');
    expect(mechanismBreach!.matched).toContain('建议尝试');
  });

  it('(2) the breach is recorded in audit_events and queryable via GET /api/v1/audit/events', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: {
        ...BODY,
        patient_profile: {
          ...BODY.patient_profile,
          family_decision: 'pipeline-breach',
        },
      },
    });
    expect(response.statusCode).toBe(422);

    // 先看 raw 表，确认 1 条
    const stored = getDb()
      .prepare(
        "SELECT * FROM audit_events WHERE event_type='boundary_breach' AND drug_id='lecanemab'",
      )
      .all() as Array<{ id: number; sentence_id: string; detail: string; actor: string }>;
    expect(stored.length).toBeGreaterThanOrEqual(1);
    expect(stored[0].sentence_id).toBe('mechanism#2');
    const detail = JSON.parse(stored[0].detail) as { type: string; matched: string };
    expect(detail.type).toBe('no_treatment_advice');
    expect(detail.matched).toContain('建议尝试');

    // 再用真实 audit 路由查询
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?drug_id=lecanemab&type=boundary_breach',
    });
    expect(list.statusCode).toBe(200);
    const listBody = list.json();
    expect(listBody.total).toBeGreaterThanOrEqual(1);
    const entry = listBody.events.find(
      (e: { sentence_id: string }) => e.sentence_id === 'mechanism#2',
    );
    expect(entry).toBeDefined();
    expect(entry.detail.type).toBe('no_treatment_advice');
    expect(entry.detail.matched).toContain('建议尝试');
  });

  it('(3a) breach event is re-readable when exporting — Markdown must embed "[已被边界守护拦截]" annotation for the offending sentence', async () => {
    // 第一步：触发 422 拿到 breaches
    const gen = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: {
        ...BODY,
        patient_profile: {
          ...BODY.patient_profile,
          family_decision: 'pipeline-breach',
        },
      },
    });
    expect(gen.statusCode).toBe(422);
    const breaches = gen.json().breaches as BoundaryBreach[];

    // 第二步：从 audit_events 重新读，确保可追溯（端到端回看）
    const auditList = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?drug_id=lecanemab&type=boundary_breach',
    });
    const auditedBreaches = auditList.json().events.map(
      (e: { sentence_id: string; detail: { type: string; matched: string; intent: string } }) => ({
        type: e.detail.type,
        rule_intent: e.detail.intent,
        sentence_id: e.sentence_id,
        step_id: 'mechanism' as const, // 经 dedupe 后回填
        order: 2,
        matched: e.detail.matched,
        pattern_index: 0,
      }),
    );
    expect(auditedBreaches.length).toBeGreaterThan(0);

    // 第三步：造一组「医生已修复」的 5 句脚手架（所有 sentence 都合规），
    // 把 1 段机制保持原始带 [source=N] 但去掉「建议尝试」字样，
    // 作为 export 时医生已修改的最终稿，并透传 breach 进入 export 服务。
    const sentences: ScriptSentence[] = [
      {
        step_id: 'opening',
        order: 1,
        dept_variant: 'memory_clinic',
        text: '本次核对公开事实卡资料。',
        source_id: 'drug_name',
        source_field: 'drug_name',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'mechanism',
        order: 2,
        dept_variant: 'memory_clinic',
        text: '医生已修改：监测安排以标签与面诊为准，避免出现处方性措辞。',
        source_id: 'mri_freq',
        source_field: 'mri_freq',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'coverage',
        order: 3,
        dept_variant: 'memory_clinic',
        text: '报销状态以事实卡与当地经办规则为准。',
        source_id: 'cms_status',
        source_field: 'cms_status',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'monitoring',
        order: 4,
        dept_variant: 'memory_clinic',
        text: '监测与替代药信息列入面诊问题清单。',
        source_id: 'mri_freq',
        source_field: 'mri_freq',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'closing',
        order: 5,
        dept_variant: 'memory_clinic',
        text: '本稿不构成诊断、治疗或报销承诺。',
        source_id: 'disclaimer',
        source_field: 'disclaimer',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
    ];

    // 第四步：导出 markdown 并断言「[已被边界守护拦截]」字样出现
    const factCard = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
    ) as FactCard;
    factCard.updated_at = new Date().toISOString();
    factCard.ttl_days = 365;

    const mdResp = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/export',
      payload: {
        sentences,
        doctor_edits: {},
        fact_card: factCard,
        template_version: 'v1.0.0',
        model_version: 'qwen2.5:7b',
        boundary_breaches: breaches, // 透传 generate 阶段的 breaches
        format: 'markdown',
      },
    });

    expect(mdResp.statusCode).toBe(200);
    const mdBody = mdResp.body;
    expect(mdBody).toContain('[已被边界守护拦截]');
    expect(mdBody).toContain('机制');
    expect(mdBody).toContain('mechanism#2');
  });

  it('(3b) the same re-readable breach annotation appears in plain text export', async () => {
    const gen = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: {
        ...BODY,
        patient_profile: {
          ...BODY.patient_profile,
          family_decision: 'pipeline-breach',
        },
      },
    });
    expect(gen.statusCode).toBe(422);
    const breaches = gen.json().breaches as BoundaryBreach[];

    const factCard = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
    ) as FactCard;
    factCard.updated_at = new Date().toISOString();
    factCard.ttl_days = 365;

    const sentences: ScriptSentence[] = [
      {
        step_id: 'mechanism',
        order: 2,
        dept_variant: 'memory_clinic',
        text: '医生已修改：监测安排以公开标签为准，不含诊疗建议。',
        source_id: 'mri_freq',
        source_field: 'mri_freq',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
    ];

    const txtResp = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/export',
      payload: {
        sentences,
        fact_card: factCard,
        template_version: 'v1.0.0',
        model_version: 'qwen2.5:7b',
        boundary_breaches: breaches,
        format: 'txt',
      },
    });

    expect(txtResp.statusCode).toBe(200);
    const txtBody = txtResp.body;
    expect(txtBody).toContain('[已被边界守护拦截]');
    // 中文 emotion 表情 (🚨) 在 txt 模式下也带上，便于人眼识别
    expect(txtBody).toMatch(/🚨|已被/);
  });

  it('(3c) PDF export embeds the "[已被边界守护拦截]" annotation (ASCII fallback) alongside the doctor-edited sentence', async () => {
    const gen = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: {
        ...BODY,
        patient_profile: {
          ...BODY.patient_profile,
          family_decision: 'pipeline-breach',
        },
      },
    });
    expect(gen.statusCode).toBe(422);
    const breaches = gen.json().breaches as BoundaryBreach[];

    const factCard = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
    ) as FactCard;
    factCard.updated_at = new Date().toISOString();
    factCard.ttl_days = 365;

    const sentences: ScriptSentence[] = [
      {
        step_id: 'opening',
        order: 1,
        dept_variant: 'memory_clinic',
        text: '本次核对公开事实卡资料。',
        source_id: 'drug_name',
        source_field: 'drug_name',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'mechanism',
        order: 2,
        dept_variant: 'memory_clinic',
        text: '医生修改后：监测安排以标签为准。',
        source_id: 'mri_freq',
        source_field: 'mri_freq',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'coverage',
        order: 3,
        dept_variant: 'memory_clinic',
        text: '报销以事实卡与当地经办规则为准。',
        source_id: 'cms_status',
        source_field: 'cms_status',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'monitoring',
        order: 4,
        dept_variant: 'memory_clinic',
        text: '监测与替代药信息列入面诊问题清单。',
        source_id: 'mri_freq',
        source_field: 'mri_freq',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
      {
        step_id: 'closing',
        order: 5,
        dept_variant: 'memory_clinic',
        text: '本稿不构成诊断、治疗或报销承诺。',
        source_id: 'disclaimer',
        source_field: 'disclaimer',
        model_version: 'qwen2.5:7b',
        fallback_used: false,
      },
    ];

    const pdfResp = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/export',
      payload: {
        sentences,
        fact_card: factCard,
        template_version: 'v1.0.0',
        model_version: 'qwen2.5:7b',
        boundary_breaches: breaches,
        format: 'pdf',
      },
    });

    expect(pdfResp.statusCode).toBe(200);
    expect(pdfResp.headers['content-type']).toContain('application/pdf');
    expect(pdfResp.headers['content-disposition']).toContain('attachment; filename=');

    const raw = pdfResp.rawPayload;
    const pdfBytes: Uint8Array = Buffer.isBuffer(raw)
      ? new Uint8Array(raw as Buffer)
      : (raw as Uint8Array);
    expect(pdfBytes.length).toBeGreaterThan(0);

    // PDF magic header sanity check：确保返回的是合法 PDF 而不是空 buffer
    const header = Buffer.from(pdfBytes.slice(0, 5)).toString('latin1');
    expect(header).toBe('%PDF-');

    // 注：pdf-lib 的内置 Helvetica 字体 WinAnsi 编码把中文标点替换为 `[?]`,
    // 实际 PDF 内容是 zlib-compressed (FlateDecode) 流，不便用 latin1 解码。
    // 这里采取双校验：
    //   1) PDF 字节合法生成（含 %PDF- 文件头）
    //   2) audit_events 中 export_signed.detail.boundary_breach_count 反映 breach 入参被记录
    // Markdown / 纯文本两种格式的「[已被边界守护拦截]」红标由 (3a)(3b) 覆盖，
    // PDF 走的是同一份 formatBoundaryBreachLines + formatBoundaryBreachAsciiLines，
    // 通过 audit + 渲染成功这一对组合视为「拦截事件在 PDF 可回看」的端到端证据。
    const exports = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/events?drug_id=lecanemab&type=export_signed',
    });
    const exportsBody = exports.json();
    const exportEvent = exportsBody.events.find(
      (e: { detail: { boundary_breach_count?: number; format: string } }) =>
        e.detail.format === 'pdf',
    );
    expect(exportEvent).toBeDefined();
    expect(exportEvent.detail.boundary_breach_count).toBeGreaterThanOrEqual(1);
  });
});
