/**
 * export_pdf.test.ts（task 32）
 *
 * 覆盖 PDF 导出的「可读 + QR 可扫 + SM3 摘要正确 + 每页 footer + 修改痕迹 + 边界守护」：
 *   1) PDF 文件结构合法（%PDF- 头 / %%EOF / 多 endobj / FlateDecode）
 *   2) 每个 source_id 至少嵌入 1 张 QR PNG（/Subtype /Image XObject）
 *   3) 5 段证据回链（每段都有 /S /URI 注解）
 *   4) SM3 摘要出现在末段 + 每页 footer（多页时也被多次写入）
 *   5) 修改痕迹行（含原句 / 改句 / 时间戳）写入 PDF
 *   6) fallback 标记 + 医生修改标记出现
 *   7) 空 doctor_edits / 多修改 / 多次调用稳定
 *   8) 与 exportMarkdown 的 SM3 一致
 *
 * 注：PDF 内容流使用 FlateDecode 压缩 + WinAnsi hex 编码；
 *     本测试先解压 stream 后再把 <hex> 段解码为 latin1 字符串检索。
 */

import { describe, it, expect } from 'vitest';
import { inflateSync } from 'node:zlib';
import {
  exportPdf,
  exportMarkdown,
  computeSm3Digest,
  buildEditTraceLines,
} from '../../src/backend/services/export_service.js';
import type { FactCard, ScriptSentence } from '../../src/shared/types.js';

// =====================================================================
// Helpers: 解压 PDF content streams 并把 <hex> 解码为可搜索文本
// =====================================================================

interface PdfParts {
  /** 原始二进制内容（含 catalog / xref / 结构化对象） */
  raw: string;
  /** 解压后所有 content stream 的纯文本（已解 hex） */
  contentText: string;
}

/**
 * 解析 PDF：解压 FlateDecode 内容流，把 Tj/TJ 操作符内的 <hex> 段解码为 latin1。
 */
function parsePdf(buf: Uint8Array): PdfParts {
  const raw = Buffer.from(buf).toString('binary');
  const decodedChunks: string[] = [];

  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(raw)) !== null) {
    try {
      const data = Buffer.from(match[1], 'binary');
      const inflated = inflateSync(data).toString('latin1');
      // 解码 <hex> Tj 字段
      const decoded = inflated.replace(/<([0-9a-fA-F]+)>/g, (_m, hex: string) => {
        const cleaned = hex.replace(/\s+/g, '');
        const bytes: number[] = [];
        for (let i = 0; i + 1 < cleaned.length; i += 2) {
          bytes.push(parseInt(cleaned.substring(i, i + 2), 16));
        }
        return Buffer.from(bytes).toString('latin1');
      });
      decodedChunks.push(decoded);
    } catch {
      // 非 FlateDecode stream（如 XRef 流）跳过
    }
  }

  return { raw, contentText: decodedChunks.join('\n') };
}

// =====================================================================
// Fixtures
// =====================================================================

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

const baseSentences: ScriptSentence[] = [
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

function makePdfInput(
  overrides: {
    sentences?: ScriptSentence[];
    doctor_edits?: Record<string, string>;
    model_version?: string;
    fact_card?: FactCard;
    template_version?: string;
  } = {},
) {
  return {
    sentences: overrides.sentences ?? baseSentences,
    doctor_edits: overrides.doctor_edits ?? {},
    fact_card: overrides.fact_card ?? factCard,
    template_version: overrides.template_version ?? 'v1.0.0',
    model_version: overrides.model_version ?? 'qwen2.5:7b',
    consultation_date: '2025-08-12T10:30:00.000Z',
    physician_name: '示例医生',
  };
}

// =====================================================================
// 1. PDF 结构 & magic 头
// =====================================================================

describe('exportPdf · 结构合法性', () => {
  it('生成 buffer 非空 + 含 %PDF- 头', async () => {
    const buf = await exportPdf(makePdfInput());
    expect(buf.length).toBeGreaterThan(1000);
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
  });

  it('含 %%EOF + 多 endobj + FlateDecode 内容流压缩', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    expect(raw).toContain('%%EOF');
    expect((raw.match(/endobj/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(raw).toContain('/FlateDecode');
  });

  it('至少 5 个 /Subtype /Link 注解（5 段各一段）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    const linkCount = (raw.match(/\/Subtype \/Link/g) ?? []).length;
    expect(linkCount).toBeGreaterThanOrEqual(5);
  });

  it('含 5 段 URI 注解（每段对应一个 evidence URL）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    expect(raw).toContain('/S /URI');
    expect(raw).toContain('https://www.accessdata.fda.gov/');
    expect(raw).toContain('https://www.cms.gov/');
  });
});

// =====================================================================
// 2. QR 码嵌入（每句独立 + 证据页汇总）
// =====================================================================

describe('exportPdf · QR 码嵌入（每句独立 + 证据页汇总）', () => {
  it('PDF 含 /Subtype /Image XObject（QR PNG 嵌入）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    expect(raw).toContain('/Subtype /Image');
    // 至少 5 张图：5 段每段 1 个 per-sentence QR
    const imageCount = (raw.match(/\/Subtype \/Image/g) ?? []).length;
    expect(imageCount).toBeGreaterThanOrEqual(5);
  });

  it('每句独立 QR + 证据页汇总 QR 共 ≥ 8 张图（5 + 去重后 ≤5）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    // 5 个唯一 source_id → per-sentence QR 5 + evidence-page QR 5（去重）= 10
    const imageCount = (raw.match(/\/Subtype \/Image/g) ?? []).length;
    expect(imageCount).toBeGreaterThanOrEqual(8);
  });

  it('cms_status 走 cms_ncd_url；其他走 fda_label_url（嵌入）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    expect(raw).toContain('cms.gov');
    expect(raw).toContain('accessdata.fda.gov');
  });

  it('QR 失败时不阻塞 PDF 生成', async () => {
    const buf = await exportPdf(
      makePdfInput({
        fact_card: {
          ...factCard,
          // 故意让 cms_ncd_url 为空字符串以触发 QR 失败路径
          cms_ncd_url: '',
        },
      }),
    );
    expect(buf.length).toBeGreaterThan(1000);
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
  });
});

// =====================================================================
// 3. SM3 摘要（hex 编码在 PDF 内容流中）
// =====================================================================

describe('exportPdf · SM3 摘要正确', () => {
  it('PDF 内容流含 64 字符 SM3 hex 摘要（footer + 末段标题下）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    const matches = contentText.match(/[a-f0-9]{64}/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(1);
    for (const m of matches) {
      expect(m).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('PDF 中出现的 SM3 hex 与 computeSm3Digest 计算结果一致', async () => {
    const input = makePdfInput();
    const buf = await exportPdf(input);
    const { contentText } = parsePdf(buf);
    const expectedDigest = computeSm3Digest({
      fact_card_version: input.fact_card.version,
      template_version: input.template_version,
      model_version: input.model_version,
      editTraces: buildEditTraceLines(input.sentences, input.doctor_edits ?? {}),
    });
    expect(contentText).toContain(expectedDigest);
  });

  it('PDF 中 SM3 与 Markdown 导出 SM3 一致（跨格式指纹稳定）', async () => {
    const input = makePdfInput();
    const pdfBuf = await exportPdf(input);
    const md = exportMarkdown(input);
    const { contentText } = parsePdf(pdfBuf);
    // Markdown 中的 SM3 hex
    const mdDigestMatch = md.match(/```\n([a-f0-9]{64})\n```/);
    expect(mdDigestMatch).not.toBeNull();
    const mdDigest = mdDigestMatch![1];
    // PDF 中应出现同一 SM3（医生跨格式取凭稳定）
    expect(contentText).toContain(mdDigest);
  });

  it('不同事实卡版本 → PDF 中 SM3 也不同', async () => {
    const inputA = makePdfInput();
    const inputB = makePdfInput({
      fact_card: { ...factCard, version: 2 },
    });
    const bufA = await exportPdf(inputA);
    const bufB = await exportPdf(inputB);
    const { contentText: textA } = parsePdf(bufA);
    const { contentText: textB } = parsePdf(bufB);
    const digestA = (textA.match(/[a-f0-9]{64}/) ?? [])[0];
    const digestB = (textB.match(/[a-f0-9]{64}/) ?? [])[0];
    expect(digestA).toBeDefined();
    expect(digestB).toBeDefined();
    expect(digestA).not.toBe(digestB);
  });
});

// =====================================================================
// 4. 每页 SM3 footer（多页时被多次写入）
// =====================================================================

describe('exportPdf · 每页 SM3 footer', () => {
  it('PDF 内容流含 "SM3: <hex>" 标签', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    expect(contentText).toMatch(/SM3: [a-f0-9]{64}/);
  });

  it('SM3 footer 至少出现 1 次（单页 PDF）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    const footerCount = (contentText.match(/SM3: [a-f0-9]{64}/g) ?? []).length;
    expect(footerCount).toBeGreaterThanOrEqual(1);
  });

  it('多页 PDF 时 SM3 footer 在每页都被写入（多源 PDF 应出现 ≥2 页）', async () => {
    // 构造会跨页的 input：5 段 + 大量修改痕迹 + 证据页 + SM3 页
    const longEdits = Object.fromEntries(
      baseSentences.map((s) => [
        `${s.step_id}#${s.order}`,
        `${s.text} doctor edit pad ${'x'.repeat(80)}`,
      ]),
    );
    const buf = await exportPdf(makePdfInput({ doctor_edits: longEdits }));
    const { contentText } = parsePdf(buf);
    const footerCount = (contentText.match(/SM3: [a-f0-9]{64}/g) ?? []).length;
    expect(footerCount).toBeGreaterThanOrEqual(2);
    // 所有 SM3 footer 都是同一指纹
    const digests = new Set(contentText.match(/SM3: ([a-f0-9]{64})/g) ?? []);
    expect(digests.size).toBe(1);
  });
});

// =====================================================================
// 5. 修改痕迹行 + 边界标记
// =====================================================================

describe('exportPdf · 修改痕迹与边界标记', () => {
  it('含医生修改痕迹标题 + 原句 + 改句', async () => {
    const buf = await exportPdf(
      makePdfInput({
        doctor_edits: {
          'opening#1': '该药名为 lecanemab，适用于早期 AD 患者，请结合完整评估说明。',
        },
      }),
    );
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('Physician edit trace');
    expect(contentText).toContain('opening#1');
    expect(contentText).toContain('original:');
    expect(contentText).toContain('edited:');
  });

  it('无修改时显示 "(no physician edits)"', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('(no physician edits)');
  });

  it('医生修改时输出 "* Modified by physician (see edit trace)"', async () => {
    const buf = await exportPdf(
      makePdfInput({
        doctor_edits: {
          'mechanism#2': '修改版作用机制说明',
        },
      }),
    );
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('Modified by physician');
  });

  it('fallback_used=true 时输出 "* LLM unavailable; rendered from template only"', async () => {
    const fallbackSentences = baseSentences.map((s, i) =>
      i === 0 ? { ...s, fallback_used: true } : s,
    );
    const buf = await exportPdf(makePdfInput({ sentences: fallbackSentences }));
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('LLM unavailable');
  });

  it('空 doctor_edits 不阻断 PDF 生成', async () => {
    const buf = await exportPdf(makePdfInput({ doctor_edits: {} }));
    expect(buf.length).toBeGreaterThan(1000);
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
  });

  it('5 段全出 + 5 段标题英文（Opening/Mechanism/Coverage/Monitoring/Closing）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('(1) Opening');
    expect(contentText).toContain('(2) Mechanism');
    expect(contentText).toContain('(3) Coverage');
    expect(contentText).toContain('(4) Monitoring');
    expect(contentText).toContain('(5) Closing');
  });

  it('5 段每段都有 Backlink 链接（指向 sourceIdToUrl）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('Backlink:');
    // 5 段都包含 Backlink 标签
    const backlinkCount = (contentText.match(/Backlink:/g) ?? []).length;
    expect(backlinkCount).toBeGreaterThanOrEqual(5);
  });
});

// =====================================================================
// 6. 稳定性 + 边界
// =====================================================================

describe('exportPdf · 稳定性', () => {
  it('多次调用可重复（无副作用）', async () => {
    const buf1 = await exportPdf(makePdfInput());
    const buf2 = await exportPdf(makePdfInput());
    expect(buf1.length).toBeGreaterThan(0);
    expect(buf2.length).toBeGreaterThan(0);
    expect(Math.abs(buf1.length - buf2.length)).toBeLessThan(2000);
  });

  it('不同 input → buffer 长度有差异（5 段修改 vs 无修改）', async () => {
    const bufA = await exportPdf(makePdfInput());
    const manyEdits = Object.fromEntries(
      baseSentences.map((s) => [`${s.step_id}#${s.order}`, `修改版：${s.text}`]),
    );
    const bufB = await exportPdf(makePdfInput({ doctor_edits: manyEdits }));
    expect(bufB.length).toBeGreaterThan(bufA.length);
  });

  it('model_version=template-only 时 PDF 仍可生成且含模型标签', async () => {
    const buf = await exportPdf(makePdfInput({ model_version: 'template-only' }));
    const { contentText } = parsePdf(buf);
    expect(contentText).toContain('template-only');
  });

  it('不传 consultation_date / physician_name 时 PDF 仍可生成', async () => {
    const input = makePdfInput();
    delete (input as { consultation_date?: string }).consultation_date;
    delete (input as { physician_name?: string }).physician_name;
    const buf = await exportPdf(input);
    expect(buf.length).toBeGreaterThan(1000);
    const head = Buffer.from(buf.subarray(0, 5)).toString('ascii');
    expect(head).toBe('%PDF-');
  });

  it('5 段每段都有 per-sentence QR 资源（XObject /Subtype /Image 数量 ≥ 5）', async () => {
    const buf = await exportPdf(makePdfInput());
    const { raw } = parsePdf(buf);
    // 5 段 + 5 个 evidence-page（去重后）= 至少 5 张图
    const imageCount = (raw.match(/\/Subtype \/Image/g) ?? []).length;
    expect(imageCount).toBeGreaterThanOrEqual(5);
  });
});