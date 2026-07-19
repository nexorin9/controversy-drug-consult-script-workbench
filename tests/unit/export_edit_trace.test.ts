/**
 * export_edit_trace.test.ts（task 33）
 *
 * 覆盖 buildEditTrace / formatEditTraceLine / computeSm3Digest / audit_events 落库：
 *   - 修改行格式：固定 5 段（ts | sentence_id | 原句 | 改句 | source_id） + 分隔符 ` | `
 *   - buildEditTrace 与 buildEditTraceLines 行为一致（同输入产同条目数 / 同顺序）
 *   - SM3 摘要稳定性：相同输入 → 相同 64 hex；不同 input → 不同 hex；含修改痕迹与不含差异显著
 *   - audit_events 落库：exportScript 触发 export_signed 事件，detail JSON 含 sm3_digest / format / edit_trace_count / 三版本号
 *
 * 不重复覆盖：buildEditTraceLines 与 exportMarkdown 表格渲染（已在 export_service.test.ts）
 */

import { describe, it, expect, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import {
  buildEditTrace,
  buildEditTraceLines,
  computeSm3Digest,
  exportScript,
  formatEditTraceLine,
  type EditTraceEntry,
  type ExportInput,
} from '../../src/backend/services/export_service.js';
import type { FactCard, ScriptSentence } from '../../src/shared/types.js';

const factCard: FactCard = {
  drug_id: 'lecanemab',
  version: 1,
  fda_label_url: 'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/761269s001lbl.pdf',
  cms_ncd_url: 'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
  fda_status: 'accelerated_approval',
  cms_status: 'covered_with_conditions',
  updated_at: '2025-01-15T00:00:00.000Z',
  ttl_days: 365,
  payload: {
    drug_name: 'Lecanemab (Leqembi)',
    indication: '用于符合标签条件的早期阿尔茨海默病人群',
    mmse_required: { min: 22, max: 30 },
    mri_monitoring: { frequency: '治疗前及按标签安排 MRI 监测', interval_weeks: 4 },
    adverse_events: {
      aria_e: '标签列出的 ARIA-E 风险',
      aria_h: '标签列出的 ARIA-H 风险',
      other: ['输注相关反应', '头痛'],
    },
    monthly_cost_usd_estimate: 26500,
    alternative_drug: 'memantine',
    disclaimer: '本卡仅整理 FDA/CMS 公开信息，不构成诊断、治疗或报销承诺。',
  },
};

const sentences: ScriptSentence[] = [
  {
    step_id: 'opening',
    order: 1,
    dept_variant: 'memory_clinic',
    text: '该药名为 lecanemab，适用于早期阿尔茨海默病。',
    source_id: 'drug_name',
    source_field: 'payload.drug_name',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'mechanism',
    order: 2,
    dept_variant: 'memory_clinic',
    text: '作用机制为针对 Aβ 蛋白的抗体。',
    source_id: 'indication',
    source_field: 'payload.indication',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'coverage',
    order: 3,
    dept_variant: 'memory_clinic',
    text: 'CMS 在满足条件时予以报销。',
    source_id: 'cms_status',
    source_field: 'cms_ncd_url',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'monitoring',
    order: 4,
    dept_variant: 'memory_clinic',
    text: '需按标签安排 MRI 监测。',
    source_id: 'mri_freq',
    source_field: 'payload.mri_monitoring.frequency',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'closing',
    order: 5,
    dept_variant: 'memory_clinic',
    text: '本卡仅整理公开信息。',
    source_id: 'disclaimer',
    source_field: 'payload.disclaimer',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
];

function makeInput(overrides: Partial<ExportInput> = {}): ExportInput {
  return {
    sentences,
    doctor_edits: {},
    fact_card: factCard,
    template_version: 'v1.0.0',
    model_version: 'qwen2.5:7b',
    consultation_date: '2025-08-12T10:30:00.000Z',
    physician_name: '示例医生',
    ...overrides,
  };
}

// =====================================================================
// 组 1：formatEditTraceLine 单行格式（5 段固定结构 + 分隔符）
// =====================================================================

describe('export_edit_trace · formatEditTraceLine 行格式', () => {
  it('输出包含 ts + sentence_id + 原句 + 改句 + source_id 五段', () => {
    const line = formatEditTraceLine({
      sentence_id: 'opening#1',
      step_id: 'opening',
      order: 1,
      original: '该药名为 lecanemab，适用于早期阿尔茨海默病。',
      edited: '该药名为 lecanemab（Leqembi），适用于早期阿尔茨海默病患者。',
      ts: '2025-08-12T11:00:00.000Z',
      source_id: 'drug_name',
    });
    expect(line).toContain('2025-08-12T11:00:00.000Z');
    expect(line).toContain('opening#1');
    expect(line).toContain('原句: 该药名为 lecanemab');
    expect(line).toContain('改句: 该药名为 lecanemab（Leqembi）');
    expect(line).toContain('source_id: drug_name');
  });

  it('分隔符为「 | 」（空格 + 竖线 + 空格），共 4 处', () => {
    const line = formatEditTraceLine({
      sentence_id: 'mechanism#2',
      step_id: 'mechanism',
      order: 2,
      original: 'a',
      edited: 'b',
      ts: '2025-08-12T11:00:00.000Z',
      source_id: 'indication',
    });
    const matches = line.match(/ \| /g) ?? [];
    expect(matches.length).toBe(4);
  });

  it('原句 / 改句内包含 | 字符时不破坏格式（保留原始可读性）', () => {
    const line = formatEditTraceLine({
      sentence_id: 'opening#1',
      step_id: 'opening',
      order: 1,
      original: '原句含 | 字符',
      edited: '改句也含 | 字符',
      ts: '2025-08-12T11:00:00.000Z',
      source_id: 'drug_name',
    });
    expect(line).toContain('原句: 原句含 | 字符');
    expect(line).toContain('改句: 改句也含 | 字符');
    // 注：payload 内的 | 字符会让 split(' | ') 产生更多段；本格式的设计取舍是
    // 保留原始可读性（医务处飞检时可直接复制粘贴），不强制 split-clean。
    // 验证关键约束：ts 段、sentence_id 段、source_id 段未受污染；
    // 这些段在 payload 之前 / 之后，不参与 | 冲突。
    expect(line.startsWith('2025-08-12T11:00:00.000Z')).toBe(true);
    expect(line).toContain(' | opening#1 | ');
    expect(line.endsWith(' | source_id: drug_name')).toBe(true);
  });

  it('中文字符不被转义', () => {
    const line = formatEditTraceLine({
      sentence_id: 'closing#5',
      step_id: 'closing',
      order: 5,
      original: '本卡仅整理公开信息。',
      edited: '本卡仅整理 FDA/CMS 公开信息，最终决定由您与医生共同做出。',
      ts: '2025-08-12T11:00:00.000Z',
      source_id: 'disclaimer',
    });
    expect(line).toContain('本卡仅整理公开信息');
    expect(line).toContain('您与医生共同做出');
  });

  it('ts 始终为完整 ISO 8601（不裁剪 / 不替换）', () => {
    const ts = '2026-07-19T03:14:15.926Z';
    const line = formatEditTraceLine({
      sentence_id: 'opening#1',
      step_id: 'opening',
      order: 1,
      original: 'a',
      edited: 'b',
      ts,
      source_id: 'drug_name',
    });
    // ts 是 split(' | ') 后第一段
    expect(line.split(' | ')[0]).toBe(ts);
  });
});

// =====================================================================
// 组 2：buildEditTrace 与 buildEditTraceLines 行为一致（条目数 / 顺序）
// =====================================================================

describe('export_edit_trace · buildEditTrace 列表行为', () => {
  it('无 doctor_edits 返回空数组', () => {
    const lines = buildEditTrace(sentences, {});
    expect(lines).toEqual([]);
  });

  it('仅 edited !== original 的修改入列', () => {
    const lines = buildEditTrace(sentences, {
      'opening#1': '改后版本',
      'mechanism#2': sentences[1].text, // 与原文相同
      'coverage#3': '', // 空编辑
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('opening#1');
    expect(lines[0]).toContain('改后版本');
  });

  it('按 step.order 升序排列', () => {
    const lines = buildEditTrace(
      sentences,
      {},
      [
        {
          sentence_id: 'monitoring#4',
          step_id: 'monitoring',
          order: 4,
          original: 'a',
          edited: 'b',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'mri_freq',
        },
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'c',
          edited: 'd',
          ts: '2025-08-12T11:01:00.000Z',
          source_id: 'drug_name',
        },
        {
          sentence_id: 'mechanism#2',
          step_id: 'mechanism',
          order: 2,
          original: 'e',
          edited: 'f',
          ts: '2025-08-12T11:02:00.000Z',
          source_id: 'indication',
        },
      ],
    );
    expect(lines).toHaveLength(3);
    // 顺序由 order 升序决定，与 ts 无关
    expect(lines[0]).toContain('opening#1');
    expect(lines[1]).toContain('mechanism#2');
    expect(lines[2]).toContain('monitoring#4');
  });

  it('buildEditTrace 与 buildEditTraceLines 对同一输入条目数 / 顺序一致', () => {
    const doctorEdits = {
      'opening#1': '改后开场',
      'mechanism#2': '改后机制',
      'coverage#3': '', // 空编辑不入列
    };
    const lines = buildEditTrace(sentences, doctorEdits);
    const entries = buildEditTraceLines(sentences, doctorEdits);
    expect(lines.length).toBe(entries.length);
    expect(lines.length).toBe(2);
    for (let i = 0; i < entries.length; i++) {
      expect(lines[i]).toContain(entries[i].sentence_id);
      expect(lines[i]).toContain(entries[i].original);
      expect(lines[i]).toContain(entries[i].edited);
      expect(lines[i]).toContain(`source_id: ${entries[i].source_id}`);
    }
  });

  it('显式 editTraces 优先于 doctorEdits（与 buildEditTraceLines 语义对齐）', () => {
    const lines = buildEditTrace(
      sentences,
      { 'opening#1': 'doctor_edits 应被忽略' },
      [
        {
          sentence_id: 'closing#5',
          step_id: 'closing',
          order: 5,
          original: 'old',
          edited: 'new',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'disclaimer',
        },
      ],
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('closing#5');
    expect(lines[0]).not.toContain('doctor_edits 应被忽略');
  });
});

// =====================================================================
// 组 3：SM3 摘要稳定（含修改痕迹 / 不含差异显著）
// =====================================================================

describe('export_edit_trace · SM3 摘要稳定', () => {
  it('同输入 → 同 64 hex SM3', () => {
    const input = {
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'a',
          edited: 'b',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ] as EditTraceEntry[],
    };
    const a = computeSm3Digest(input);
    const b = computeSm3Digest(input);
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it('不同事实卡版本 → 不同 SM3', () => {
    const base = {
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [] as EditTraceEntry[],
    };
    const a = computeSm3Digest({ ...base, fact_card_version: 1 });
    const b = computeSm3Digest({ ...base, fact_card_version: 2 });
    expect(a).not.toBe(b);
  });

  it('不同模板版本 → 不同 SM3', () => {
    const base = {
      fact_card_version: 1,
      model_version: 'qwen2.5:7b',
      editTraces: [] as EditTraceEntry[],
    };
    const a = computeSm3Digest({ ...base, template_version: 'v1.0.0' });
    const b = computeSm3Digest({ ...base, template_version: 'v1.0.1' });
    expect(a).not.toBe(b);
  });

  it('不同模型版本 → 不同 SM3', () => {
    const base = {
      fact_card_version: 1,
      template_version: 'v1.0.0',
      editTraces: [] as EditTraceEntry[],
    };
    const a = computeSm3Digest({ ...base, model_version: 'qwen2.5:7b' });
    const b = computeSm3Digest({ ...base, model_version: 'qwen2.5:14b' });
    expect(a).not.toBe(b);
  });

  it('含修改痕迹 → SM3 与不含差异显著', () => {
    const base = {
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
    };
    const empty = computeSm3Digest({ ...base, editTraces: [] });
    const withEdit = computeSm3Digest({
      ...base,
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'a',
          edited: 'b',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    expect(empty).not.toBe(withEdit);
  });

  it('修改痕迹仅 edited 字段差异 → SM3 不同（证明 hash 反映修改内容）', () => {
    const base = {
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
    };
    const a = computeSm3Digest({
      ...base,
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'x',
          edited: 'y',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    const b = computeSm3Digest({
      ...base,
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'x',
          edited: 'z',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    expect(a).not.toBe(b);
  });

  it('buildEditTrace 输出不参与 SM3 摘要计算（仅结构化 editTraces 参与）', () => {
    // 验证：buildEditTrace 是用于飞检文本展示，与 SM3 输入（结构化 editTraces）解耦
    const entries: EditTraceEntry[] = [
      {
        sentence_id: 'opening#1',
        step_id: 'opening',
        order: 1,
        original: 'a',
        edited: 'b',
        ts: '2025-08-12T11:00:00.000Z',
        source_id: 'drug_name',
      },
    ];
    const lines = buildEditTrace(sentences, {}, entries);
    expect(lines).toHaveLength(1);
    const digest = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: entries,
    });
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    // 同一 entries 两次算 SM3 应稳定
    const digest2 = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: entries,
    });
    expect(digest).toBe(digest2);
  });
});

// =====================================================================
// 组 4：audit_events 落库（exportScript → DB）
// =====================================================================

describe('export_edit_trace · audit_events 落库', () => {
  let db: ReturnType<typeof BetterSqlite3>;

  beforeEach(() => {
    db = new BetterSqlite3(':memory:');
    db.exec(`
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        drug_id TEXT NOT NULL,
        sentence_id TEXT,
        actor TEXT NOT NULL,
        detail TEXT
      );
    `);
  });

  it('exportScript → audit_events 含 export_signed + sm3_digest + edit_trace_count', async () => {
    await exportScript(
      makeInput({
        doctor_edits: {
          'opening#1': '医生改写后的开场句',
        },
      }),
      'markdown',
      db,
    );
    const events = db
      .prepare(
        `SELECT event_type, drug_id, actor, detail FROM audit_events WHERE event_type='export_signed'`,
      )
      .all() as Array<{ event_type: string; drug_id: string; actor: string; detail: string }>;
    expect(events).toHaveLength(1);
    const detail = JSON.parse(events[0].detail);
    expect(detail.format).toBe('markdown');
    expect(detail.fact_card_version).toBe(1);
    expect(detail.template_version).toBe('v1.0.0');
    expect(detail.model_version).toBe('qwen2.5:7b');
    expect(detail.edit_trace_count).toBe(1);
    expect(detail.sm3_digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('无医生修改时 edit_trace_count=0 + SM3 仍稳定落库', async () => {
    await exportScript(makeInput(), 'pdf', db);
    const events = db
      .prepare(`SELECT detail FROM audit_events WHERE event_type='export_signed'`)
      .all() as Array<{ detail: string }>;
    expect(events).toHaveLength(1);
    const detail = JSON.parse(events[0].detail);
    expect(detail.edit_trace_count).toBe(0);
    expect(detail.format).toBe('pdf');
    expect(detail.sm3_digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('同一输入两次导出 → 两条 audit_events 且 sm3_digest 一致（前提：edit_traces 由调用方注入固定 ts）', async () => {
    // 关键：buildEditTraceLines 在 doctorEdits 模式下会调用 new Date().toISOString()，
    // 故两次导出默认 ts 不同 → SM3 不同。本测试改用显式 edit_traces（固定 ts），
    // 验证「同一份显式痕迹 → 同 SM3 多次落库」的稳定路径。
    const fixedTraces: EditTraceEntry[] = [
      {
        sentence_id: 'opening#1',
        step_id: 'opening',
        order: 1,
        original: '原句',
        edited: '医生改写后的开场句',
        ts: '2025-08-12T11:00:00.000Z',
        source_id: 'drug_name',
      },
    ];
    const input = makeInput({ edit_traces: fixedTraces });
    await exportScript(input, 'markdown', db);
    await exportScript(input, 'markdown', db);
    const events = db
      .prepare(`SELECT detail FROM audit_events WHERE event_type='export_signed' ORDER BY id ASC`)
      .all() as Array<{ detail: string }>;
    expect(events).toHaveLength(2);
    const d1 = JSON.parse(events[0].detail);
    const d2 = JSON.parse(events[1].detail);
    expect(d1.sm3_digest).toBe(d2.sm3_digest);
    expect(d1.edit_trace_count).toBe(1);
    expect(d2.edit_trace_count).toBe(1);
  });

  it('audit_events 落库失败不阻塞导出（best-effort）', async () => {
    const brokenDb = new BetterSqlite3(':memory:');
    brokenDb.exec(`
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        drug_id TEXT NOT NULL,
        sentence_id TEXT,
        actor TEXT NOT NULL,
        detail TEXT
      );
    `);
    brokenDb.close();
    const artifact = await exportScript(makeInput(), 'markdown', brokenDb);
    expect(artifact.buffer.length).toBeGreaterThan(0);
  });

  it('db=null 时不写 audit_events 但仍可导出', async () => {
    const artifact = await exportScript(makeInput(), 'txt', null);
    expect(artifact.buffer.length).toBeGreaterThan(0);
  });

  it('audit_events.detail.sm3_digest 与 computeSm3Digest 计算结果一致', async () => {
    // 关键：doctor_edits 模式下 buildEditTraceLines 会注入 new Date().toISOString()，
    // 故预期 digest 必须在 exportScript 调用前用同一组 EditTraceEntry 算。
    // 用显式 edit_traces + 固定 ts，可保证 exportScript 内的 buildEditTraceLines
    // 也返回同一组 traces，digest 才可断言相等。
    const fixedTraces: EditTraceEntry[] = [
      {
        sentence_id: 'opening#1',
        step_id: 'opening',
        order: 1,
        original: sentences[0].text,
        edited: '医生改写',
        ts: '2025-08-12T11:00:00.000Z',
        source_id: 'drug_name',
      },
      {
        sentence_id: 'coverage#3',
        step_id: 'coverage',
        order: 3,
        original: sentences[2].text,
        edited: '医生改写报销段',
        ts: '2025-08-12T11:01:00.000Z',
        source_id: 'cms_status',
      },
    ];
    const input = makeInput({ edit_traces: fixedTraces });
    const expected = computeSm3Digest({
      fact_card_version: input.fact_card.version,
      template_version: input.template_version,
      model_version: input.model_version,
      editTraces: buildEditTraceLines(
        input.sentences,
        input.doctor_edits ?? {},
        input.edit_traces,
      ),
    });
    await exportScript(input, 'markdown', db);
    const events = db
      .prepare(`SELECT detail FROM audit_events WHERE event_type='export_signed'`)
      .all() as Array<{ detail: string }>;
    const detail = JSON.parse(events[0].detail);
    expect(detail.sm3_digest).toBe(expected);
    expect(detail.edit_trace_count).toBe(2);
  });
});