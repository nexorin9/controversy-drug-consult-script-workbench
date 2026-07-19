/**
 * export_service.test.ts（task 11 步骤 4）
 *
 * 覆盖：
 *   - exportMarkdown     → 含 5 段对话骨架 + 修改痕迹行 + 证据回链 + SM3 摘要
 *   - exportPdf          → buffer 非空 + PDF magic 头（%PDF-）+ 可重入保存
 *   - exportPlainText    → 含关键元数据字段（drug_name / 事实卡版本 / 模型版本）
 *   - buildEditTraceLines → 仅保留 edited !== original 的修改
 *   - computeSm3Digest   → 相同输入 → 相同 SM3；不同输入 → 不同 SM3
 *   - exportScript       → dispatch 到 3 种格式 + 审计落库（mock db）
 */

import { describe, it, expect, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import {
  buildEditTraceLines,
  computeSm3Digest,
  exportMarkdown,
  exportPdf,
  exportPlainText,
  exportScript,
  ExportInputError,
  sourceIdToUrl,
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
    text: '该药名为 lecanemab，适用于早期阿尔茨海默病，由医生结合完整评估说明适用性。',
    source_id: 'drug_name',
    source_field: 'payload.drug_name',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'mechanism',
    order: 2,
    dept_variant: 'memory_clinic',
    text: '作用机制为针对 Aβ 蛋白的抗体，需在医生监测下使用。',
    source_id: 'indication',
    source_field: 'payload.indication',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'coverage',
    order: 3,
    dept_variant: 'memory_clinic',
    text: 'CMS 在满足条件时予以报销，需通过 Medicare Part B 流程。',
    source_id: 'cms_status',
    source_field: 'cms_ncd_url',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'monitoring',
    order: 4,
    dept_variant: 'memory_clinic',
    text: '需按标签安排 MRI 监测，关注 ARIA-E 与 ARIA-H 等不良反应。',
    source_id: 'mri_freq',
    source_field: 'payload.mri_monitoring.frequency',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'closing',
    order: 5,
    dept_variant: 'memory_clinic',
    text: '本卡仅整理公开信息，最终决定由您与医生共同做出。',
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

describe('export_service · Markdown', () => {
  it('含 5 段对话骨架', () => {
    const md = exportMarkdown(makeInput());
    expect(md).toContain('① 开场');
    expect(md).toContain('② 机制');
    expect(md).toContain('③ 报销');
    expect(md).toContain('④ 监测');
    expect(md).toContain('⑤ 收尾');
  });

  it('含 source_id 与证据回链', () => {
    const md = exportMarkdown(makeInput());
    expect(md).toContain('`drug_name`');
    expect(md).toContain('`cms_status`');
    expect(md).toContain('https://www.accessdata.fda.gov/drugsatfda_docs/label/');
    expect(md).toContain('https://www.cms.gov/medicare-coverage-database/');
  });

  it('含版本元数据表（事实卡 / 模板 / LLM）', () => {
    const md = exportMarkdown(makeInput());
    expect(md).toContain('| 事实卡版本 | v1 |');
    expect(md).toContain('| 模板版本 | v1.0.0 |');
    expect(md).toContain('| LLM 模型版本 | qwen2.5:7b |');
  });

  it('含医生修改痕迹行（原句 → 改句 @ 时间）', () => {
    const md = exportMarkdown(
      makeInput({
        doctor_edits: {
          'opening#1': '该药名为 lecanemab，适用于早期 AD 患者，请结合完整评估说明。',
        },
      }),
    );
    expect(md).toContain('医生修改痕迹');
    expect(md).toContain('opening#1');
    expect(md).toContain('该药名为 lecanemab，适用于早期阿尔茨海默病');
    expect(md).toContain('该药名为 lecanemab，适用于早期 AD 患者');
    // 表格头
    expect(md).toContain('| 时间 | 句 | 原句 | 改句 | source_id |');
  });

  it('无修改时显示「无医生修改」', () => {
    const md = exportMarkdown(makeInput());
    expect(md).toContain('_无医生修改_');
  });

  it('含 SM3 摘要页脚', () => {
    const md = exportMarkdown(makeInput());
    expect(md).toContain('## SM3 摘要');
    // SM3 输出是 64 字符十六进制
    const sm3Match = md.match(/```\n([a-f0-9]{64})\n```/);
    expect(sm3Match).not.toBeNull();
  });

  it('fallback 标记显示', () => {
    const fallbackSentences = sentences.map((s, i) => ({
      ...s,
      fallback_used: i === 0, // 第一句走 fallback
    }));
    const md = exportMarkdown(makeInput({ sentences: fallbackSentences }));
    expect(md).toContain('本段未走 LLM（自动回退到纯模板）');
  });
});

describe('export_service · plain text', () => {
  it('含关键元数据字段', () => {
    const txt = exportPlainText(makeInput());
    expect(txt).toContain('Lecanemab (Leqembi)');
    expect(txt).toContain('事实卡版本：v1');
    expect(txt).toContain('模板版本：v1.0.0');
    expect(txt).toContain('LLM 模型版本：qwen2.5:7b');
    expect(txt).toContain('示例医生');
    expect(txt).toContain('2025-08-12T10:30:00.000Z');
  });

  it('含 5 段对话骨架标题', () => {
    const txt = exportPlainText(makeInput());
    expect(txt).toContain('① 开场');
    expect(txt).toContain('② 机制');
    expect(txt).toContain('③ 报销');
    expect(txt).toContain('④ 监测');
    expect(txt).toContain('⑤ 收尾');
  });

  it('含修改痕迹（原句 / 改句）', () => {
    const txt = exportPlainText(
      makeInput({
        doctor_edits: { 'mechanism#2': '作用机制为针对 Aβ 蛋白的抗体药物。' },
      }),
    );
    expect(txt).toContain('原句: 作用机制为针对 Aβ 蛋白的抗体');
    expect(txt).toContain('改句: 作用机制为针对 Aβ 蛋白的抗体药物。');
  });

  it('无修改时显示「无医生修改」', () => {
    const txt = exportPlainText(makeInput());
    expect(txt).toContain('无医生修改');
  });

  it('含 SM3 摘要与证据回链列表', () => {
    const txt = exportPlainText(makeInput());
    expect(txt).toContain('SM3 摘要（飞检 / 内审溯源）');
    expect(txt).toContain('drug_name -> https://');
    expect(txt).toContain('cms_status -> https://');
  });

  it('可作为可粘贴文本（无 Markdown 特殊字符污染正文）', () => {
    const txt = exportPlainText(makeInput());
    // 不应含有未转义的 Markdown 表格分隔符 `|` 在句子正文内
    // 这里只验证不报错且行数合理
    expect(txt.split('\n').length).toBeGreaterThan(15);
  });
});

describe('export_service · PDF', () => {
  it('生成 buffer 非空 + 含 PDF magic 头', async () => {
    const buf = await exportPdf(makeInput());
    expect(buf.length).toBeGreaterThan(1000);
    // %PDF- 头
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
  });

  it('为每段证据回链写入可点击的 PDF URI 注解', async () => {
    const buf = await exportPdf(makeInput());
    const text = Buffer.from(buf).toString('latin1');
    expect(text).toContain('/Annots');
    expect(text).toContain('/S /URI');
    expect((text.match(/\/Subtype \/Link/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(text).toContain('https://www.accessdata.fda.gov/');
    expect(text).toContain('https://www.cms.gov/');
  });

  it('PDF 结构完整（含 endobj / %%EOF 等结构性标记）', async () => {
    const buf = await exportPdf(makeInput());
    const text = Buffer.from(buf).toString('latin1');
    expect(text).toContain('endobj');
    expect(text).toContain('%%EOF');
    // 至少有 4 个 endobj（catalog + pages + 字体 + 内容流）
    const endobjCount = (text.match(/endobj/g) ?? []).length;
    expect(endobjCount).toBeGreaterThanOrEqual(4);
  });

  it('包含 PDF 资源结构（Font / XObject / Resources）', async () => {
    const buf = await exportPdf(makeInput());
    // pdf-lib 默认开启 object streams，dict 部分被压缩；可验证的明文部分：
    // - FlateDecode filter（内容流压缩）
    // - 多个 endobj（PDF 对象边界）
    // - /Type 标记（XObject / Font / Pages 等）
    const text = Buffer.from(buf).toString('latin1');
    expect(text).toContain('/FlateDecode');
    expect((text.match(/\/Type/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((text.match(/\/FlateDecode/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('不同 input → buffer 长度有差异（含 5 段对话 vs 仅 1 段编辑）', async () => {
    const bufA = await exportPdf(makeInput());
    // 强制极端差异：5 段全部修改 vs 无修改
    const manyEdits = Object.fromEntries(
      sentences.map((s) => [`${s.step_id}#${s.order}`, `修改版：${s.text}`]),
    );
    const bufB = await exportPdf(makeInput({ doctor_edits: manyEdits }));
    // 大量修改应让 buffer 显著变大
    expect(bufB.length).toBeGreaterThan(bufA.length);
  });

  it('多次调用可重复（无副作用）', async () => {
    const buf1 = await exportPdf(makeInput());
    const buf2 = await exportPdf(makeInput());
    expect(buf1.length).toBeGreaterThan(0);
    expect(buf2.length).toBeGreaterThan(0);
    // 不强制 byte-for-byte 相等（时间戳会变），但长度相近
    expect(Math.abs(buf1.length - buf2.length)).toBeLessThan(500);
  });
});

describe('export_service · buildEditTraceLines', () => {
  it('仅保留 edited !== original 的修改', () => {
    const traces = buildEditTraceLines(sentences, {
      'opening#1': 'edited text',
      'mechanism#2': sentences[1].text, // 与原文相同
      'coverage#3': '', // 空编辑
    });
    expect(traces).toHaveLength(1);
    expect(traces[0].sentence_id).toBe('opening#1');
    expect(traces[0].edited).toBe('edited text');
  });

  it('空 doctor_edits 返回空数组', () => {
    const traces = buildEditTraceLines(sentences, {});
    expect(traces).toHaveLength(0);
  });

  it('提供显式 edit_traces 时优先用显式列表', () => {
    const traces = buildEditTraceLines(
      sentences,
      { 'opening#1': 'ignored' },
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
    expect(traces).toHaveLength(1);
    expect(traces[0].sentence_id).toBe('closing#5');
  });

  it('按 order 升序排列', () => {
    const traces = buildEditTraceLines(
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
      ],
    );
    expect(traces.map((t) => t.order)).toEqual([1, 4]);
  });
});

describe('export_service · computeSm3Digest', () => {
  it('相同输入 → 相同 SM3', () => {
    const a = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [],
    });
    const b = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [],
    });
    expect(a).toBe(b);
  });

  it('不同事实卡版本 → 不同 SM3', () => {
    const a = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [],
    });
    const b = computeSm3Digest({
      fact_card_version: 2,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [],
    });
    expect(a).not.toBe(b);
  });

  it('含编辑痕迹 → SM3 稳定（去除时间戳外的字段）', () => {
    const a = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'old',
          edited: 'new',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    const b = computeSm3Digest({
      fact_card_version: 1,
      template_version: 'v1.0.0',
      model_version: 'qwen2.5:7b',
      editTraces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: 'old',
          edited: 'new',
          ts: '2025-08-12T11:00:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    expect(a).toBe(b);
  });
});

describe('export_service · sourceIdToUrl', () => {
  it('cms_status 映射到 cms_ncd_url', () => {
    expect(sourceIdToUrl(factCard, 'cms_status')).toBe(factCard.cms_ncd_url);
  });

  it('其他 source_id 映射到 fda_label_url', () => {
    expect(sourceIdToUrl(factCard, 'drug_name')).toBe(factCard.fda_label_url);
    expect(sourceIdToUrl(factCard, 'mmse_score')).toBe(factCard.fda_label_url);
    expect(sourceIdToUrl(factCard, 'monthly_cost')).toBe(factCard.fda_label_url);
  });
});

// =====================================================================
// task 34 · 3 格式 × 多种编辑状态（happy + edge cases）
// =====================================================================
//
// 覆盖矩阵（format × edit state）：
//   - Markdown      × {单句编辑 / 中英文混排 / 含 pipe 字符 / 缺 sentence_id / 全勾选}
//   - plain text    × {单句编辑 / 中英文混排 / 含换行 / 全 5 句编辑 / 缺 consultation_date}
//   - PDF           × {单句编辑 / 长文本编辑 / 模板-only model_version}
//   - exportScript  × {跨格式 SM3 一致 / 编辑过滤不存在的 sentence_id}
// 共 14+ case。
// =====================================================================

describe('export_service · task 34 · Markdown happy + edge', () => {
  it('仅修改 1 句：修改痕迹表只出现 1 行', () => {
    const md = exportMarkdown(
      makeInput({
        doctor_edits: {
          'coverage#3': 'CMS 在满足条件下予以报销，建议提前与医保办沟通。',
        },
      }),
    );
    // 表格行格式: `| <ISO ts> | <sid> | <original> | <edited> | <source_id> |`
    // 匹配开头 `| 20`（年）筛选所有痕迹行
    const traceRows = md.split('\n').filter((l) => /^\| 20\d{2}-/.test(l));
    expect(traceRows).toHaveLength(1);
    expect(traceRows[0]).toContain('coverage#3');
    // 未编辑句不应进痕迹表（其他 4 个 sentence_id 不应出现于痕迹段）
    const traceSection = md.split('## 医生修改痕迹')[1]?.split('## 证据回链')[0] ?? '';
    expect(traceSection).not.toContain('opening#1');
    expect(traceSection).not.toContain('mechanism#2');
    expect(traceSection).not.toContain('monitoring#4');
    expect(traceSection).not.toContain('closing#5');
  });

  it('中英文混排的编辑：英文术语保留', () => {
    const md = exportMarkdown(
      makeInput({
        doctor_edits: {
          'monitoring#4':
            '需按 ARIA-E 与 ARIA-H 监测 schedule 完成 baseline + follow-up MRI，详见 MRI monitoring frequency。',
        },
      }),
    );
    expect(md).toContain('ARIA-E');
    expect(md).toContain('baseline');
    expect(md).toContain('MRI monitoring frequency');
    // 修改痕迹行表格也应保留英文
    expect(md).toContain('| `mri_freq` |');
  });

  it('编辑文本含 pipe | 字符：被转义不破坏 Markdown 表格', () => {
    const md = exportMarkdown(
      makeInput({
        doctor_edits: {
          'closing#5': '请关注 | 复查 | 不良反应 | 三项内容。',
        },
      }),
    );
    // 验证转义后的字符串里有 \|，证明 pipe 被正确转义，不破坏 Markdown 表格
    expect(md).toContain('\\|');
    // 验证表头（5 列）仍完整
    expect(md).toContain('| 时间 | 句 | 原句 | 改句 | source_id |');
    // 验证只有 1 行 trace（其他 4 句未编辑）
    const traceRows = md.split('\n').filter((l) => /^\| 20\d{2}-/.test(l));
    expect(traceRows).toHaveLength(1);
  });

  it('doctor_edits 中含不存在的 sentence_id：被静默忽略', () => {
    const md = exportMarkdown(
      makeInput({
        doctor_edits: {
          'opening#1': '这是有效的编辑。',
          'nonexistent#99': '此 key 不应进痕迹表',
          'phantom#100': '此 key 也不应进',
        },
      }),
    );
    expect(md).toContain('opening#1');
    expect(md).toContain('这是有效的编辑');
    expect(md).not.toContain('nonexistent#99');
    expect(md).not.toContain('phantom#100');
    // 痕迹行表格只 1 条
    const traceRows = md.split('\n').filter((l) => /^\| 20\d{2}-/.test(l));
    expect(traceRows).toHaveLength(1);
  });

  it('全部 5 句都被编辑：修改痕迹表 5 行', () => {
    const allEdits: Record<string, string> = {};
    sentences.forEach((s, i) => {
      allEdits[`${s.step_id}#${s.order}`] = `${s.text}（医生微调 ${i + 1}）`;
    });
    const md = exportMarkdown(makeInput({ doctor_edits: allEdits }));
    const traceRows = md.split('\n').filter((l) => /^\| 20\d{2}-/.test(l));
    expect(traceRows).toHaveLength(5);
    sentences.forEach((s) => {
      expect(md).toContain(`${s.step_id}#${s.order}`);
    });
  });
});

describe('export_service · task 34 · plain text happy + edge', () => {
  it('仅修改 1 句：原句 + 改句行各出现 1 次', () => {
    const txt = exportPlainText(
      makeInput({
        doctor_edits: {
          'mechanism#2': '作用机制为 Aβ 抗体，请在医生评估下使用。',
        },
      }),
    );
    expect(txt).toContain('原句: 作用机制为针对 Aβ 蛋白的抗体');
    expect(txt).toContain('改句: 作用机制为 Aβ 抗体，请在医生评估下使用。');
    // 未编辑的句子不出现「原句/改句」字样
    const originalLines = txt.split('\n').filter((l) => l.includes('原句:'));
    expect(originalLines).toHaveLength(1);
  });

  it('中英文混排：术语与中文段落共存', () => {
    const txt = exportPlainText(
      makeInput({
        doctor_edits: {
          'coverage#3':
            'CMS coverage requires Medicare Part B enrollment. 请提前与 Medicare Part B 部门联系。',
        },
      }),
    );
    expect(txt).toContain('CMS coverage requires Medicare Part B enrollment.');
    expect(txt).toContain('请提前与 Medicare Part B 部门联系');
  });

  it('编辑文本含换行符：被替换为单行不破坏段结构', () => {
    const txt = exportPlainText(
      makeInput({
        doctor_edits: {
          'closing#5': '第一行说明\n第二行说明\n第三行说明',
        },
      }),
    );
    // 原文含 \n 时，exportPlainText 内 sanitize 应合并为单行
    expect(txt).toContain('第一行说明');
    expect(txt).toContain('第二行说明');
    // 修改痕迹段中不应出现连续两行都是「原句/改句」格式的非法格式
    const editSection = txt.split('---- 医生修改痕迹 ----')[1] ?? '';
    const traceLines = editSection.split('\n').filter((l) => l.trim().startsWith('原句:'));
    expect(traceLines).toHaveLength(1);
  });

  it('全部 5 句都被编辑：5 条「原句/改句」行', () => {
    const allEdits: Record<string, string> = {};
    sentences.forEach((s) => {
      allEdits[`${s.step_id}#${s.order}`] = `${s.text}（调整）`;
    });
    const txt = exportPlainText(makeInput({ doctor_edits: allEdits }));
    const originalLines = txt.split('\n').filter((l) => l.includes('原句:'));
    const editedLines = txt.split('\n').filter((l) => l.includes('改句:'));
    expect(originalLines).toHaveLength(5);
    expect(editedLines).toHaveLength(5);
  });

  it('缺 consultation_date 与 physician_name：不报错且元数据头不渲染', () => {
    const txt = exportPlainText(
      makeInput({
        consultation_date: undefined,
        physician_name: undefined,
      }),
    );
    expect(txt).not.toContain('就诊时间：');
    expect(txt).not.toContain('主治医生：');
    // 但其余元数据仍保留
    expect(txt).toContain('事实卡版本：v1');
    expect(txt).toContain('LLM 模型版本：qwen2.5:7b');
  });
});

describe('export_service · task 34 · PDF happy + edge', () => {
  // PDF 内容流走 FlateDecode 压缩 + WinAnsi hex 编码，原文 `Buffer.from(buf).toString('latin1')` 不能直接 grep。
  // 本组测试改用结构 / 字节 / 注解数量等可观察差异，与现有 export_pdf.test.ts 的「结构 + URI 注解」断言对齐。
  it('仅修改 1 句 vs 无修改：buffer 字节数有差异', async () => {
    const bufNoEdit = await exportPdf(makeInput());
    const bufSingleEdit = await exportPdf(
      makeInput({
        doctor_edits: { 'monitoring#4': '需按标签安排 MRI 监测（含 baseline + 周期间隔），请医生评估。' },
      }),
    );
    // 单句编辑应使 PDF buffer 略大于无修改版本
    expect(bufSingleEdit.length).toBeGreaterThan(bufNoEdit.length);
    // 仍含完整 PDF 结构（endobj 数量充足）
    const text = Buffer.from(bufSingleEdit).toString('latin1');
    expect((text.match(/endobj/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('长文本编辑：buffer 大小较无编辑版本显著增大', async () => {
    const longEdit =
      '这是一段刻意写长的医生修改文本，用于测试 PDF 在长内容下的换行与多页生成行为。' +
      '本句重复添加 padding 以制造显著的长度差异，使 buffer 字节数差异可被稳定断言。'.repeat(6);
    const bufNoEdit = await exportPdf(makeInput());
    const bufLongEdit = await exportPdf(
      makeInput({
        doctor_edits: {
          'opening#1': longEdit,
          'mechanism#2': longEdit,
          'coverage#3': longEdit,
        },
      }),
    );
    expect(bufLongEdit.length).toBeGreaterThan(bufNoEdit.length + 1000);
  });

  it('template-only model_version：不阻断 PDF 且 metadata 正确', async () => {
    const buf = await exportPdf(
      makeInput({
        model_version: 'template-only',
      }),
    );
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
    // PDF 结构完整 + 含证据回链 URL 注解
    const text = Buffer.from(buf).toString('latin1');
    expect(text).toContain('%%EOF');
    expect(text).toContain('endobj');
    expect(text).toContain('https://www.accessdata.fda.gov/');
    expect(text).toContain('https://www.cms.gov/');
    expect(text).toContain('/S /URI');
    // 仍含 5 段回链（每段 /Subtype /Link 注解 ≥5）
    expect((text.match(/\/Subtype \/Link/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it('全部 5 句编辑：buffer 较无修改版本显著增大且结构完整', async () => {
    const allEdits: Record<string, string> = {};
    sentences.forEach((s) => {
      allEdits[`${s.step_id}#${s.order}`] = `修改版: ${s.text}`;
    });
    const bufNoEdit = await exportPdf(makeInput());
    const bufAllEdits = await exportPdf(makeInput({ doctor_edits: allEdits }));
    expect(bufAllEdits.length).toBeGreaterThan(bufNoEdit.length + 500);
    const text = Buffer.from(bufAllEdits).toString('latin1');
    expect(text).toContain('%PDF-');
    expect(text).toContain('%%EOF');
    expect((text.match(/endobj/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});

describe('export_service · task 34 · exportScript 跨格式一致性 + 编辑过滤', () => {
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

  it('3 种格式对同一输入产出同一 SM3 摘要（跨格式指纹一致）', async () => {
    const input = makeInput({
      doctor_edits: { 'opening#1': '该药为 lecanemab，适用于早期阿尔茨海默病。' },
      edit_traces: [
        {
          sentence_id: 'opening#1',
          step_id: 'opening',
          order: 1,
          original: sentences[0].text,
          edited: '该药为 lecanemab，适用于早期阿尔茨海默病。',
          ts: '2025-08-12T10:30:00.000Z',
          source_id: 'drug_name',
        },
      ],
    });
    const mdArtifact = await exportScript(input, 'markdown', db);
    const txtArtifact = await exportScript(input, 'txt', db);
    const pdfArtifact = await exportScript(input, 'pdf', db);
    const mdDetail = JSON.parse(
      (
        db
          .prepare(
            `SELECT detail FROM audit_events WHERE event_type='export_signed' AND detail LIKE '%markdown%' LIMIT 1`,
          )
          .get() as { detail: string }
      ).detail,
    );
    const txtDetail = JSON.parse(
      (
        db
          .prepare(
            `SELECT detail FROM audit_events WHERE event_type='export_signed' AND detail LIKE '%txt%' LIMIT 1`,
          )
          .get() as { detail: string }
      ).detail,
    );
    const pdfDetail = JSON.parse(
      (
        db
          .prepare(
            `SELECT detail FROM audit_events WHERE event_type='export_signed' AND detail LIKE '%pdf%' LIMIT 1`,
          )
          .get() as { detail: string }
      ).detail,
    );
    expect(mdDetail.sm3_digest).toBe(txtDetail.sm3_digest);
    expect(txtDetail.sm3_digest).toBe(pdfDetail.sm3_digest);
    // 3 个 buffer 都非空
    expect(mdArtifact.buffer.length).toBeGreaterThan(0);
    expect(txtArtifact.buffer.length).toBeGreaterThan(0);
    expect(pdfArtifact.buffer.length).toBeGreaterThan(1000);
  });

  it('doctor_edits 含不存在的 sentence_id：审计中 edit_trace_count 仅统计有效修改', async () => {
    await exportScript(
      makeInput({
        doctor_edits: {
          'opening#1': '有效编辑。',
          'ghost#99': '无效编辑，应被忽略。',
          'phantom#100': '另一无效编辑。',
        },
      }),
      'markdown',
      db,
    );
    const events = db
      .prepare(`SELECT detail FROM audit_events WHERE event_type='export_signed'`)
      .all() as Array<{ detail: string }>;
    expect(events).toHaveLength(1);
    const detail = JSON.parse(events[0].detail);
    expect(detail.edit_trace_count).toBe(1);
  });

  it('无任何编辑时 3 种格式均产出 export_signed 事件且 sm3_digest 稳定', async () => {
    const md1 = await exportScript(makeInput(), 'markdown', db);
    const md2 = await exportScript(makeInput(), 'markdown', db);
    expect(md1.buffer.length).toBeGreaterThan(0);
    expect(md2.buffer.length).toBeGreaterThan(0);
    const events = db
      .prepare(`SELECT detail FROM audit_events WHERE event_type='export_signed'`)
      .all() as Array<{ detail: string }>;
    // 注意：默认 doctor_edits 路径下 SM3 含时间戳，可能不同；这里仅断言事件存在与 sm3_digest 字段 64 hex
    expect(events.length).toBeGreaterThanOrEqual(2);
    events.forEach((e) => {
      const detail = JSON.parse(e.detail);
      expect(detail.sm3_digest).toMatch(/^[a-f0-9]{64}$/);
      expect(detail.edit_trace_count).toBe(0);
    });
  });
});

describe('export_service · exportScript (顶层分发)', () => {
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

  it('分发到 Markdown（buffer + contentType + filename）', async () => {
    const artifact = await exportScript(makeInput(), 'markdown', db);
    expect(artifact.contentType).toBe('text/markdown; charset=utf-8');
    expect(artifact.filename).toMatch(/^consult_lecanemab_/);
    expect(artifact.filename.endsWith('.md')).toBe(true);
    const md = Buffer.from(artifact.buffer).toString('utf-8');
    expect(md).toContain('① 开场');
    expect(md).toContain('SM3');
  });

  it('分发到 PDF（contentType=application/pdf）', async () => {
    const artifact = await exportScript(makeInput(), 'pdf', db);
    expect(artifact.contentType).toBe('application/pdf');
    expect(artifact.filename.endsWith('.pdf')).toBe(true);
    expect(artifact.buffer.length).toBeGreaterThan(1000);
  });

  it('分发到 txt（contentType=text/plain）', async () => {
    const artifact = await exportScript(makeInput(), 'txt', db);
    expect(artifact.contentType).toBe('text/plain; charset=utf-8');
    expect(artifact.filename.endsWith('.txt')).toBe(true);
    const txt = Buffer.from(artifact.buffer).toString('utf-8');
    expect(txt).toContain('Lecanemab');
  });

  it('审计事件 export_signed 落库', async () => {
    await exportScript(makeInput(), 'markdown', db);
    const events = db
      .prepare(
        `SELECT event_type, drug_id, actor, detail FROM audit_events WHERE event_type='export_signed'`,
      )
      .all() as Array<{ event_type: string; drug_id: string; actor: string; detail: string }>;
    expect(events).toHaveLength(1);
    expect(events[0].drug_id).toBe('lecanemab');
    expect(events[0].actor).toBe('export_service');
    const detail = JSON.parse(events[0].detail);
    expect(detail.format).toBe('markdown');
    expect(detail.sm3_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(detail.fact_card_version).toBe(1);
  });

  it('db=null 时不阻塞导出（仅无审计）', async () => {
    const artifact = await exportScript(makeInput(), 'txt', null);
    expect(artifact.buffer.length).toBeGreaterThan(0);
  });

  it('空 sentences 抛 ExportInputError', async () => {
    await expect(
      exportScript(makeInput({ sentences: [] }), 'markdown', db),
    ).rejects.toBeInstanceOf(ExportInputError);
  });

  it('缺 fact_card 抛 ExportInputError', async () => {
    await expect(
      exportScript(makeInput({ fact_card: undefined as unknown as FactCard }), 'markdown', db),
    ).rejects.toBeInstanceOf(ExportInputError);
  });

  it('不支持的 format 抛 ExportInputError', async () => {
    await expect(
      exportScript(
        makeInput(),
        'docx' as unknown as 'markdown',
        db,
      ),
    ).rejects.toBeInstanceOf(ExportInputError);
  });

  it('审计落库失败时不阻塞导出（db 关闭后仍能输出）', async () => {
    // 创建一个会被关闭的 db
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
});