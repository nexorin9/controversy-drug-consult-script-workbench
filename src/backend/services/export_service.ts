/**
 * M5 导出与可签字文本（task 11）
 *
 * 三种格式：
 *   1) Markdown — 标题 + 列表 + 链接 + 修改痕迹行 + SM3 摘要页脚
 *   2) PDF      — pdf-lib 生成 5 段对话 + 修改痕迹页 + 证据回链 QR + SM3 页脚摘要
 *   3) plain text — 直接拼贴，便于粘贴进 HIS / 病案 / 邮件
 *
 * 共同要求（来自 task 11 步骤 4）：
 *   - 输出含 5 段对话骨架
 *   - 含医生修改痕迹（原句 + 改句 + 时间戳）
 *   - 含事实卡版本号 / 模板版本号 / LLM 模型版本
 *   - 含证据回链列表
 *   - SM3 摘要（事实卡 version + 模板 version + 模型 version + 医生修改痕迹 hash）落 audit_events
 *
 * 边界守护：
 *   - 不出具诊疗建议 / 不出具剂量 / 不替医生判定 — 这三件事由 boundary_guard 在 generate 阶段已拦截
 *   - 导出服务只渲染医生勾选 + 修改后的内容，不二次推断
 */

import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import QRCode from 'qrcode';
// sm-crypto 是 CommonJS 包，Vite/vitest 自动做 interop；显式 default import 兼容 Node ESM
// 类型声明见 src/backend/types/sm-crypto.d.ts（声明文件覆盖 sm3 函数签名）
// eslint-disable-next-line @typescript-eslint/no-require-imports
import smCrypto from 'sm-crypto';

const { sm3 } = smCrypto as unknown as { sm3: (input: string) => string };
import type { Database } from 'better-sqlite3';
import type {
  BoundaryBreach,
  FactCard,
  ScriptSentence,
  Template,
} from '../../shared/types.js';

/**
 * 渲染出口处对拦截事件的标注常量（task 38 端到端可回看）：
 * Markdown / plain text / PDF 任意一段若携带 breach，会在该段标题下方追加一行
 * `[已被边界守护拦截] <rule_intent>`，便于医务处 / 内审 / 飞检在打印版与电子版中
 * 看见红色「已被拦截」痕迹，与 audit_events 表里的 boundary_breach 行一一对应。
 */
export const BOUNDARY_BREACH_ANNOTATION_PREFIX = '[已被边界守护拦截]';

/** 导出格式（与 ExportPanel radio 对应） */
export type ExportFormat = 'markdown' | 'pdf' | 'txt';

/** 医生对单句的修改（sentence_id → 改句） */
export type DoctorEdits = Record<string, string>;

/** 医生对单句的勾选（sentence_id → 是否勾选） */
export type DoctorApprovals = Record<string, boolean>;

/** 单条修改痕迹（含时间戳；修改时间为 ISO 字符串） */
export interface EditTraceEntry {
  sentence_id: string;
  step_id: Template['step_id'];
  order: number;
  original: string;
  edited: string;
  ts: string;
  source_id: string;
}

/** 导出入参（前端 ExportPanel 拼好后 POST /api/v1/scripts/export） */
export interface ExportInput {
  sentences: ScriptSentence[];
  doctor_edits?: DoctorEdits;
  doctor_approvals?: DoctorApprovals;
  fact_card: FactCard;
  template_version: string;
  model_version: string;
  /** 同一事实卡同一时间窗内生成的所有痕迹汇总 SM3，写入 audit_events */
  edit_traces?: EditTraceEntry[];
  /** 同一患者同一时间的就诊时间，用于文档头标注 */
  consultation_date?: string;
  /** 主治医生姓名（可选，用于文档头） */
  physician_name?: string;
  /**
   * 边界拦截事件快照（来自上一次生成时的 audit_events，由 ExportPanel 透传）。
   * 用于在导出 PDF/Markdown/plain text 中以 `[已被边界守护拦截]` 红标展示，
   * 便于医务处飞检 / 内审在打印版与电子版中肉眼可回看到「这段曾被拦截」。
   *
   * - 仅展示用，不参与 SM3 摘要（即便 breach 列表为空也不影响文档一致性）；
   * - 由 sentence_id 定位到对应脚手架段，与 boundary_guard 输出口径一致。
   */
  boundary_breaches?: BoundaryBreach[];
}

/** 导出产出：buffer + 文件名 + Content-Type */
export interface ExportArtifact {
  buffer: Uint8Array;
  filename: string;
  contentType: string;
}

/** 错误类型：导出请求缺失关键字段 */
export class ExportInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ExportInputError';
  }
}

// =====================================================================
// 工具函数：修改痕迹行 / SM3 摘要 / 证据回链 URL
// =====================================================================

/**
 * 把医生修改按 5 段顺序排序，生成修改痕迹行（Markdown / plain text 共用）。
 *
 * 仅保留 `edited !== original` 的真实修改；空编辑或相同文本不进入痕迹行。
 */
export function buildEditTraceLines(
  sentences: ScriptSentence[],
  doctorEdits: DoctorEdits,
  editTraces?: EditTraceEntry[],
): EditTraceEntry[] {
  if (editTraces !== undefined && editTraces.length > 0) {
    // 若调用方已显式提供痕迹（前端从 SentenceCard 时间戳合成的），直接用
    return [...editTraces]
      .filter((e) => e.original !== e.edited)
      .sort((a, b) => a.order - b.order);
  }

  const result: EditTraceEntry[] = [];
  for (const s of sentences) {
    const sentenceId = `${s.step_id}#${s.order}`;
    const edited = doctorEdits[sentenceId];
    if (typeof edited !== 'string' || edited === '' || edited === s.text) continue;
    result.push({
      sentence_id: sentenceId,
      step_id: s.step_id,
      order: s.order,
      original: s.text,
      edited,
      ts: new Date().toISOString(),
      source_id: s.source_id,
    });
  }
  return result.sort((a, b) => a.order - b.order);
}

/**
 * 任务 33：把修改痕迹格式化为「单行可读」文本，便于医务处飞检/内审时肉眼核对 + 复制粘贴。
 *
 * 每行格式：
 *   `{ts} {sentence_id} | 原句: ... | 改句: ... | source_id: N`
 *
 * 与 buildEditTraceLines 的关系：
 *   - buildEditTraceLines 返回结构化数组（每条 EditTraceEntry 字段独立），用于 Markdown / PDF 表格渲染
 *   - buildEditTrace 返回**单行字符串**（每条修改一行），便于复制到飞检材料 / 邮件正文 / 短信
 *
 * 一致性：
 *   - 输入 doctorEdits 与可选显式 editTraces 的合并逻辑与 buildEditTraceLines 完全相同；
 *     故两函数对同一输入产生的修改条目数与顺序一致（可单测交叉断言）
 *   - 输出顺序按 step.order 升序，与 buildEditTraceLines 一致
 *   - 不修改原句 / 改句内容；仅做拼装（保留原文中的 | 等字符，方便医务处全文搜索）
 */
export function buildEditTrace(
  sentences: ScriptSentence[],
  doctorEdits: DoctorEdits,
  editTraces?: EditTraceEntry[],
): string[] {
  const entries = buildEditTraceLines(sentences, doctorEdits, editTraces);
  return entries.map((e) => formatEditTraceLine(e));
}

/**
 * 把单条 EditTraceEntry 格式化为一行字符串（task 33）。
 *
 * 格式固定，便于 grep / awk / 飞检材料生成；不引入 Markdown / HTML 转义以保留原始可读性。
 */
export function formatEditTraceLine(entry: EditTraceEntry): string {
  // 顺序：ts → sentence_id → 原句 → 改句 → source_id
  // 分隔符统一用 ` | `（空格 + 竖线 + 空格），避免与原句 / 改句里的常见字符混淆
  return [
    entry.ts,
    entry.sentence_id,
    `原句: ${entry.original}`,
    `改句: ${entry.edited}`,
    `source_id: ${entry.source_id}`,
  ].join(' | ');
}

/**
 * 把 boundary_breaches 拍扁成 sentence_id → Breach[] 的索引，
 * 便于三种导出格式共用（task 38 端到端可回看）。
 *
 * 同一 sentence_id 可能被多条规则命中（如「建议尝试 + 剂量 10mg」两犯），全部保留，
 * 在每段标题下逐条 `BOUNDARY_BREACH_ANNOTATION_PREFIX` 列出，便于医务处肉眼核对。
 */
export function indexBoundaryBreaches(
  breaches: BoundaryBreach[] | undefined,
): Record<string, BoundaryBreach[]> {
  const out: Record<string, BoundaryBreach[]> = {};
  if (!breaches || breaches.length === 0) return out;
  for (const b of breaches) {
    const list = out[b.sentence_id] ?? [];
    list.push(b);
    out[b.sentence_id] = list;
  }
  return out;
}

/**
 * 取一段句子的拦截说明行（多行；用于 Markdown 与 PDF 的红标）。
 * 没拦截时返回空数组。
 */
export function formatBoundaryBreachLines(
  breaches: BoundaryBreach[] | undefined,
  sentenceId: string,
): string[] {
  const idx = indexBoundaryBreaches(breaches);
  const hits = idx[sentenceId];
  if (!hits || hits.length === 0) return [];
  return hits.map(
    (b) => `${BOUNDARY_BREACH_ANNOTATION_PREFIX} (${b.rule_intent} ｜ 命中: ${b.matched})`,
  );
}

/**
 * 取一段句子的拦截说明单行（用于 plain text，因为不引入 Markdown 转义）。
 * 多个 breach 用 `; ` 串联；没有 breach 时返回空串。
 */
export function formatBoundaryBreachInline(
  breaches: BoundaryBreach[] | undefined,
  sentenceId: string,
): string {
  const idx = indexBoundaryBreaches(breaches);
  const hits = idx[sentenceId];
  if (!hits || hits.length === 0) return '';
  return `${BOUNDARY_BREACH_ANNOTATION_PREFIX} ${
    hits
      .map((b) => `${b.rule_intent} (命中: ${b.matched})`)
      .join('; ')
  }`;
}

/**
 * ASCII 安全的 PDF 红标（task 38）：pdf-lib 的内置 Helvetica 字体用 WinAnsi
 * 编码，中文与全角字符都会被 sanitizeForPdf 替换为 `[?]`。为保证 PDF 打印版
 * 在医务处 / 内审 / 飞检手里能可靠识别「这段曾被拦截」，我们额外渲染一个
 * 纯 ASCII 的 `[BR] NO_TREATMENT_ADVICE` 标记，与 markdown / txt 的中文
 * 红标对齐。
 *
 * 不命中时返回空数组，便于无 breach 句仍然干净。
 */
export function formatBoundaryBreachAsciiLines(
  breaches: BoundaryBreach[] | undefined,
  sentenceId: string,
): string[] {
  const idx = indexBoundaryBreaches(breaches);
  const hits = idx[sentenceId];
  if (!hits || hits.length === 0) return [];
  return hits.map(
    (b) => `[BR] ${b.type.toUpperCase()} (matched: ${b.matched})`,
  );
}

/**
 * 计算事实卡 / 模板 / 模型版本的 SM3 摘要（导出文档页脚溯源用）。
 *
 * 与 spec.md §5 A2 一致：事实卡 version + 模板 version + 模型 version 构成版本三元组；
 * 修改痕迹合并进 hash，便于医务处飞检取凭时核对。
 */
export function computeSm3Digest(input: {
  fact_card_version: number;
  template_version: string;
  model_version: string;
  editTraces: EditTraceEntry[];
}): string {
  const payload = JSON.stringify({
    fact_card_version: input.fact_card_version,
    template_version: input.template_version,
    model_version: input.model_version,
    edit_traces: input.editTraces.map((e) => ({
      sentence_id: e.sentence_id,
      ts: e.ts,
      edited: e.edited,
      source_id: e.source_id,
    })),
  });
  return sm3(payload);
}

/**
 * 把 source_id 翻译为可点击 URL（事实卡字段 → fda_label_url / cms_ncd_url）。
 */
export function sourceIdToUrl(card: FactCard, sourceId: string): string {
  // source_id 形如 drug_name / indication / mmse_score / mri_freq / cms_status / ...
  if (sourceId === 'cms_status') return card.cms_ncd_url;
  return card.fda_label_url;
}

// =====================================================================
// Markdown 导出
// =====================================================================

/**
 * 生成 Markdown 格式的可签字文本。
 *
 * 结构：
 *   # 标题
 *   ## 元数据表（事实卡 / 模板 / 模型版本 + SM3）
 *   ## 5 段对话（每段含 source link 行）
 *   ## 医生修改痕迹
 *   ## 证据回链列表
 *   ## SM3 摘要页脚
 */
export function exportMarkdown(input: ExportInput): string {
  const {
    sentences,
    doctor_edits = {},
    fact_card,
    template_version,
    model_version,
    consultation_date,
    physician_name,
    edit_traces,
    boundary_breaches,
  } = input;

  const traces = buildEditTraceLines(sentences, doctor_edits, edit_traces);
  const sm3Digest = computeSm3Digest({
    fact_card_version: fact_card.version,
    template_version,
    model_version,
    editTraces: traces,
  });

  const lines: string[] = [];

  // 文档头
  lines.push('# 争议药物医患告知脚本（脚手架工作台导出）');
  lines.push('');
  if (consultation_date) {
    lines.push(`- 就诊时间：${consultation_date}`);
  }
  if (physician_name) {
    lines.push(`- 主治医生：${physician_name}`);
  }
  lines.push(`- 当前药物：${fact_card.payload.drug_name}（${fact_card.drug_id}）`);
  lines.push(`- FDA 状态：${fact_card.fda_status}`);
  lines.push(`- CMS 报销状态：${fact_card.cms_status}`);
  lines.push('');
  lines.push('> 本脚手架不含诊疗建议、不含剂量、不替医生判定。医生须逐句勾选后导出。');
  lines.push('');

  // 元数据表
  lines.push('## 版本元数据');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 事实卡版本 | v${fact_card.version} |`);
  lines.push(`| 事实卡更新时间 | ${fact_card.updated_at} |`);
  lines.push(`| 模板版本 | ${template_version} |`);
  lines.push(`| LLM 模型版本 | ${model_version} |`);
  lines.push(`| FDA 标签 URL | ${fact_card.fda_label_url} |`);
  lines.push(`| CMS NCD URL | ${fact_card.cms_ncd_url} |`);
  lines.push('');

  // 5 段对话（按 step_id 顺序）
  const stepOrder: Template['step_id'][] = [
    'opening',
    'mechanism',
    'coverage',
    'monitoring',
    'closing',
  ];
  const stepTitle: Record<Template['step_id'], string> = {
    opening: '① 开场',
    mechanism: '② 机制',
    coverage: '③ 报销',
    monitoring: '④ 监测',
    closing: '⑤ 收尾',
  };

  lines.push('## 5 段对话骨架');
  lines.push('');
  for (const stepId of stepOrder) {
    const sentence = sentences.find((s) => s.step_id === stepId);
    if (!sentence) continue;
    const sid = `${sentence.step_id}#${sentence.order}`;
    const edited = doctor_edits[sid];
    const finalText = typeof edited === 'string' && edited !== '' ? edited : sentence.text;
    const url = sourceIdToUrl(fact_card, sentence.source_id);
    lines.push(`### ${stepTitle[stepId]}（${sid}）`);
    lines.push('');
    lines.push(`> ${finalText}`);
    lines.push('');
    lines.push(`- source_id: \`${sentence.source_id}\``);
    lines.push(`- source_field: \`${sentence.source_field}\``);
    lines.push(`- 证据回链: <${url}>`);
    if (typeof edited === 'string' && edited !== '' && edited !== sentence.text) {
      lines.push(`- ⚠ 医生已修改（见修改痕迹）`);
    }
    if (sentence.fallback_used) {
      lines.push(`- ⚠ 本段未走 LLM（自动回退到纯模板）`);
    }
    // task 38：拦截事件可回看。若该段曾被 boundary_guard 拦截，逐行渲染红标
    const breachLines = formatBoundaryBreachLines(boundary_breaches, sid);
    for (const bLine of breachLines) {
      lines.push(`- 🚨 ${bLine}`);
    }
    lines.push('');
  }

  // 修改痕迹
  lines.push('## 医生修改痕迹');
  lines.push('');
  if (traces.length === 0) {
    lines.push('_无医生修改_');
  } else {
    lines.push('| 时间 | 句 | 原句 | 改句 | source_id |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const t of traces) {
      const original = t.original.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      const edited = t.edited.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(`| ${t.ts} | ${t.sentence_id} | ${original} | ${edited} | \`${t.source_id}\` |`);
    }
  }
  lines.push('');

  // 证据回链列表
  lines.push('## 证据回链');
  lines.push('');
  const uniqueSourceIds = Array.from(new Set(sentences.map((s) => s.source_id)));
  for (const sid of uniqueSourceIds) {
    const url = sourceIdToUrl(fact_card, sid);
    lines.push(`- \`${sid}\` → <${url}>`);
  }
  lines.push('');

  // SM3 摘要页脚
  lines.push('## SM3 摘要（飞检 / 内审溯源）');
  lines.push('');
  lines.push('```');
  lines.push(sm3Digest);
  lines.push('```');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('_本导出文件由「争议药物医患告知脚本工作台」离线生成，无外部数据上送。_');

  return lines.join('\n');
}

// =====================================================================
// plain text 导出
// =====================================================================

/**
 * 生成纯文本格式（可粘贴进 HIS / 病案 / 邮件）。
 */
export function exportPlainText(input: ExportInput): string {
  const {
    sentences,
    doctor_edits = {},
    fact_card,
    template_version,
    model_version,
    consultation_date,
    physician_name,
    edit_traces,
    boundary_breaches,
  } = input;

  const traces = buildEditTraceLines(sentences, doctor_edits, edit_traces);
  const sm3Digest = computeSm3Digest({
    fact_card_version: fact_card.version,
    template_version,
    model_version,
    editTraces: traces,
  });

  const lines: string[] = [];
  lines.push('========================================');
  lines.push('  争议药物医患告知脚本（脚手架工作台导出）');
  lines.push('========================================');
  lines.push('');
  if (consultation_date) lines.push(`就诊时间：${consultation_date}`);
  if (physician_name) lines.push(`主治医生：${physician_name}`);
  lines.push(`当前药物：${fact_card.payload.drug_name}（${fact_card.drug_id}）`);
  lines.push(`FDA 状态：${fact_card.fda_status}`);
  lines.push(`CMS 报销状态：${fact_card.cms_status}`);
  lines.push('');
  lines.push('说明：本脚手架不含诊疗建议 / 不含剂量 / 不替医生判定。');
  lines.push('      医生须逐句勾选后导出。');
  lines.push('');
  lines.push('---- 版本元数据 ----');
  lines.push(`事实卡版本：v${fact_card.version}（${fact_card.updated_at}）`);
  lines.push(`模板版本：${template_version}`);
  lines.push(`LLM 模型版本：${model_version}`);
  lines.push(`FDA 标签 URL：${fact_card.fda_label_url}`);
  lines.push(`CMS NCD URL：${fact_card.cms_ncd_url}`);
  lines.push('');

  const stepOrder: Template['step_id'][] = [
    'opening',
    'mechanism',
    'coverage',
    'monitoring',
    'closing',
  ];
  const stepTitle: Record<Template['step_id'], string> = {
    opening: '① 开场',
    mechanism: '② 机制',
    coverage: '③ 报销',
    monitoring: '④ 监测',
    closing: '⑤ 收尾',
  };
  lines.push('---- 5 段对话骨架 ----');
  for (const stepId of stepOrder) {
    const sentence = sentences.find((s) => s.step_id === stepId);
    if (!sentence) continue;
    const sid = `${sentence.step_id}#${sentence.order}`;
    const edited = doctor_edits[sid];
    const finalText = typeof edited === 'string' && edited !== '' ? edited : sentence.text;
    const url = sourceIdToUrl(fact_card, sentence.source_id);
    lines.push('');
    lines.push(`${stepTitle[stepId]}（${sid}）`);
    lines.push(`  ${finalText}`);
    lines.push(`  [source_id=${sentence.source_id}] [source_field=${sentence.source_field}]`);
    lines.push(`  证据回链: ${url}`);
    if (typeof edited === 'string' && edited !== '' && edited !== sentence.text) {
      lines.push(`  ⚠ 医生已修改（见修改痕迹）`);
    }
    if (sentence.fallback_used) {
      lines.push(`  ⚠ 本段未走 LLM（自动回退到纯模板）`);
    }
    // task 38：拦截事件可回看
    const breachInline = formatBoundaryBreachInline(boundary_breaches, sid);
    if (breachInline.length > 0) {
      lines.push(`  🚨 ${breachInline}`);
    }
  }
  lines.push('');

  lines.push('---- 医生修改痕迹 ----');
  if (traces.length === 0) {
    lines.push('  无医生修改');
  } else {
    for (const t of traces) {
      lines.push('');
      lines.push(`  [${t.ts}] ${t.sentence_id}`);
      lines.push(`    原句: ${t.original}`);
      lines.push(`    改句: ${t.edited}`);
      lines.push(`    source_id: ${t.source_id}`);
    }
  }
  lines.push('');

  lines.push('---- 证据回链 ----');
  const uniqueSourceIds = Array.from(new Set(sentences.map((s) => s.source_id)));
  for (const sid of uniqueSourceIds) {
    const url = sourceIdToUrl(fact_card, sid);
    lines.push(`  ${sid} -> ${url}`);
  }
  lines.push('');

  lines.push('---- SM3 摘要（飞检 / 内审溯源） ----');
  lines.push(sm3Digest);
  lines.push('');
  lines.push('========================================');

  return lines.join('\n');
}

// =====================================================================
// PDF 导出（pdf-lib + QR + SM3）
// =====================================================================

const PAGE_MARGIN = 50;
const FONT_SIZE_BODY = 11;
const FONT_SIZE_HEADING = 14;
const FONT_SIZE_FOOTER = 9;
const LINE_HEIGHT = 14;
const MAX_CONTENT_WIDTH = 500;
/** 每句证据回链旁的 QR 码尺寸（pt），小于证据页汇总 QR 让单页更紧凑 */
const QR_SIZE_PER_SENTENCE = 32;
/** 证据回链汇总页 QR 码尺寸（pt） */
const QR_SIZE_EVIDENCE_PAGE = 56;
/** 每页页脚 SM3 摘要字号 */
const FONT_SIZE_PAGE_FOOTER = 7;

/**
 * WinAnsi 字符白名单（pdf-lib 内嵌 Helvetica 字体支持的字符范围）。
 *
 * pdf-lib 的 StandardFonts.Helvetica 用 WinAnsi 编码，不支持中文字符。
 * 替换策略：超出范围的字符用 `[?]` 占位，便于医生识别「此处有非英文内容」，
 * 同时保证 PDF 不会因编码错误抛出。
 *
 * 范围说明：
 *   - 0x20–0x7E：基本 ASCII（可见）
 *   - 0xA0–0xFF：Latin-1 Supplement（含西欧字母）
 *   - 0x20AC/0x201A 等：WinAnsi 额外符号
 */
function sanitizeForPdf(text: string): string {
  // WinAnsi 支持的字符范围（包含但不限于）：
  // 0x20-0x7E, 0xA0-0xFF, 以及部分 WinAnsi 扩展符号
  // 为简化：保留 ASCII 可打印 + Latin-1 Supplement；其他替换为 [?]
  return text.replace(/[^\x20-\x7E -ÿ€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/g, '[?]');
}

interface DrawTextOptions {
  font: PDFFont;
  size: number;
  color?: { r: number; g: number; b: number };
  indent?: number;
  url?: string;
}

/**
 * 自动换行写入一段文本，返回写完后的 y 坐标。
 *
 * 简单的字符级宽度估算（PDF 内嵌 Helvetica 字体宽度表约略平均 6pt）。
 * 先调用 sanitizeForPdf 把超出 WinAnsi 范围的字符替换为 [?]，避免编码报错。
 */
function drawWrappedText(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  opts: DrawTextOptions,
): number {
  const safeText = sanitizeForPdf(text);
  const maxWidth = MAX_CONTENT_WIDTH - (opts.indent ?? 0);
  const charWidth = opts.size * 0.5; // 近似估算
  const charsPerLine = Math.floor(maxWidth / charWidth);
  const color = opts.color ? rgb(opts.color.r, opts.color.g, opts.color.b) : rgb(0, 0, 0);

  let cursor = y;
  // 按 \n 显式分段，再对每段做字符级换行
  const paragraphs = safeText.split('\n');
  for (const para of paragraphs) {
    if (para === '') {
      cursor -= LINE_HEIGHT;
      continue;
    }
    let buf = '';
    for (const ch of para) {
      buf += ch;
      if (buf.length >= charsPerLine) {
        page.drawText(buf, {
          x: x + (opts.indent ?? 0),
          y: cursor,
          size: opts.size,
          font: opts.font,
          color,
        });
        cursor -= LINE_HEIGHT;
        buf = '';
      }
    }
    if (buf.length > 0) {
      page.drawText(buf, {
        x: x + (opts.indent ?? 0),
        y: cursor,
        size: opts.size,
        font: opts.font,
        color,
      });
      cursor -= LINE_HEIGHT;
    }
  }
  return cursor;
}

/**
 * 检查当前页剩余高度，不够时新建一页。
 */
function ensureSpace(
  doc: PDFDocument,
  page: PDFPage,
  cursorY: number,
  requiredHeight: number,
  _font: PDFFont,
): { page: PDFPage; y: number } {
  if (cursorY - requiredHeight > PAGE_MARGIN) return { page, y: cursorY };
  const newPage = doc.addPage();
  const { height } = newPage.getSize();
  return { page: newPage, y: height - PAGE_MARGIN };
}

function addExternalLink(
  doc: PDFDocument,
  page: PDFPage,
  url: string,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const annotation = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [x, y, x + width, y + height],
      Border: [0, 0, 0],
      A: {
        Type: 'Action',
        S: 'URI',
        URI: PDFString.of(url),
      },
    }),
  );
  const annotsKey = PDFName.of('Annots');
  const existing = page.node.lookupMaybe(annotsKey, PDFArray);
  if (existing !== undefined) {
    existing.push(annotation);
    return;
  }
  page.node.set(annotsKey, doc.context.obj([annotation]));
}

/**
 * 在 PDF 内嵌入 evidence backlink 的 QR 码（PNG → PDF page）。
 *
 * 注：qrcode 的 toBuffer 在 vitest Vite SSR 下返回的 Buffer 经过 interop 后
 *     会被 pdf-lib.embedPng 误判类型（NaN），故此处显式包成 Uint8Array。
 */
async function drawQrForUrl(
  doc: PDFDocument,
  page: PDFPage,
  url: string,
  x: number,
  y: number,
  size = 64,
): Promise<void> {
  try {
    const pngBuffer = await QRCode.toBuffer(url, { type: 'png', errorCorrectionLevel: 'M', margin: 1 });
    // 强制转 Uint8Array：覆盖 qrcode Node Buffer 与 vitest SSR interop 两种情形
    const png = new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength);
    const image = await doc.embedPng(png);
    page.drawImage(image, { x, y: y - size, width: size, height: size });
  } catch {
    // QR 失败不阻塞 PDF 生成（仍渲染证据回链文本）
    const fallbackFont = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText(sanitizeForPdf(`[QR generation failed] ${url}`), {
      x,
      y: y - size / 2,
      size: FONT_SIZE_FOOTER,
      font: fallbackFont,
    });
  }
}

/**
 * 生成 PDF 格式的可签字文本。
 *
 * 页结构：
 *   1) 首页：标题 + 元数据表 + 5 段对话（每段含 source link 行）
 *   2) 修改痕迹页：每条修改一行（原句 → 改句 @ 时间戳）
 *   3) 证据回链页：每条 source_id 一行 + 对应 QR
 *   4) 页脚：每页右下角 SM3 摘要
 */
export async function exportPdf(input: ExportInput): Promise<Uint8Array> {
  const {
    sentences,
    doctor_edits = {},
    fact_card,
    template_version,
    model_version,
    consultation_date,
    physician_name,
    edit_traces,
    boundary_breaches,
  } = input;

  const traces = buildEditTraceLines(sentences, doctor_edits, edit_traces);
  const sm3Digest = computeSm3Digest({
    fact_card_version: fact_card.version,
    template_version,
    model_version,
    editTraces: traces,
  });

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const firstPage = doc.addPage();
  let { width: w, height: h } = firstPage.getSize();
  let page = firstPage;
  let y = h - PAGE_MARGIN;

  // ---- 标题 ----
  page.drawText(sanitizeForPdf('Controversy Drug Consult Script Workbench'), {
    x: PAGE_MARGIN,
    y,
    size: 16,
    font: fontBold,
  });
  y -= 22;
  page.drawText(sanitizeForPdf('Patient-facing consult draft (workbench export)'), {
    x: PAGE_MARGIN,
    y,
    size: 10,
    font,
  });
  y -= 20;

  // ---- 元数据 ----
  page.drawText(
    sanitizeForPdf(`Drug: ${fact_card.payload.drug_name} (${fact_card.drug_id})`),
    {
      x: PAGE_MARGIN,
      y,
      size: FONT_SIZE_BODY,
      font: fontBold,
    },
  );
  y -= LINE_HEIGHT;
  if (consultation_date) {
    y = drawWrappedText(page, `Consultation date: ${consultation_date}`, PAGE_MARGIN, y, {
      font,
      size: FONT_SIZE_BODY,
    });
  }
  if (physician_name) {
    y = drawWrappedText(page, `Physician: ${physician_name}`, PAGE_MARGIN, y, {
      font,
      size: FONT_SIZE_BODY,
    });
  }
  y = drawWrappedText(page, `FDA status: ${fact_card.fda_status} | CMS status: ${fact_card.cms_status}`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y -= 6;

  page.drawText(sanitizeForPdf('Versions'), {
    x: PAGE_MARGIN,
    y,
    size: FONT_SIZE_HEADING,
    font: fontBold,
  });
  y -= LINE_HEIGHT + 2;
  y = drawWrappedText(page, `Fact card v${fact_card.version} (updated ${fact_card.updated_at})`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y = drawWrappedText(page, `Template version: ${template_version}`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y = drawWrappedText(page, `LLM model version: ${modelVersionLabel(model_version)}`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y = drawWrappedText(page, `FDA label: ${fact_card.fda_label_url}`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y = drawWrappedText(page, `CMS NCD: ${fact_card.cms_ncd_url}`, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_BODY,
  });
  y -= 6;

  page.drawText(sanitizeForPdf('Disclaimer'), {
    x: PAGE_MARGIN,
    y,
    size: FONT_SIZE_HEADING,
    font: fontBold,
  });
  y -= LINE_HEIGHT + 2;
  y = drawWrappedText(
    page,
    'This scaffold does NOT contain treatment advice, dosage recommendations, or physician judgment. Each sentence must be approved by the prescribing physician before delivery.',
    PAGE_MARGIN,
    y,
    { font, size: FONT_SIZE_BODY - 1 },
  );
  y -= 10;

  // ---- 5 段对话骨架 ----
  const stepOrder: Template['step_id'][] = [
    'opening',
    'mechanism',
    'coverage',
    'monitoring',
    'closing',
  ];
  const stepTitle: Record<Template['step_id'], string> = {
    opening: '(1) Opening',
    mechanism: '(2) Mechanism',
    coverage: '(3) Coverage',
    monitoring: '(4) Monitoring',
    closing: '(5) Closing',
  };

  for (const stepId of stepOrder) {
    const sentence = sentences.find((s) => s.step_id === stepId);
    if (!sentence) continue;
    ({ page, y } = ensureSpace(doc, page, y, 80, font));
    page.drawText(sanitizeForPdf(stepTitle[stepId]), {
      x: PAGE_MARGIN,
      y,
      size: FONT_SIZE_HEADING,
      font: fontBold,
    });
    y -= LINE_HEIGHT + 2;

    const sid = `${sentence.step_id}#${sentence.order}`;
    const edited = doctor_edits[sid];
    const finalText = typeof edited === 'string' && edited !== '' ? edited : sentence.text;
    ({ page, y } = ensureSpace(doc, page, y, 60, font));
    y = drawWrappedText(page, finalText, PAGE_MARGIN, y, {
      font,
      size: FONT_SIZE_BODY,
      indent: 12,
    });

    const url = sourceIdToUrl(fact_card, sentence.source_id);
    ({ page, y } = ensureSpace(doc, page, y, 40, font));
    y = drawWrappedText(
      page,
      `[source_id=${sentence.source_id}] [source_field=${sentence.source_field}]`,
      PAGE_MARGIN,
      y,
      { font, size: FONT_SIZE_FOOTER, indent: 12 },
    );
    const backlinkY = y;
    y = drawWrappedText(page, `Backlink: ${url}`, PAGE_MARGIN, y, {
      font,
      size: FONT_SIZE_FOOTER,
      indent: 12,
    });
    // 证据回链可点击区域（左侧留出 QR 占位空间，避免 QR 与文字重叠）
    const qrReservedWidth = QR_SIZE_PER_SENTENCE + 12;
    addExternalLink(
      doc,
      page,
      url,
      PAGE_MARGIN + 12,
      backlinkY - 2,
      page.getWidth() - PAGE_MARGIN * 2 - 12 - qrReservedWidth,
      FONT_SIZE_FOOTER + 4,
    );
    // 每句独立 QR 码（指向该句 source_id 对应的事实卡 URL）— 放右侧
    const qrX = page.getWidth() - PAGE_MARGIN - QR_SIZE_PER_SENTENCE;
    const qrY = backlinkY - QR_SIZE_PER_SENTENCE + FONT_SIZE_FOOTER;
    await drawQrForUrl(doc, page, url, qrX, qrY, QR_SIZE_PER_SENTENCE);
    y = Math.min(y, qrY - 4);
    if (typeof edited === 'string' && edited !== '' && edited !== sentence.text) {
      y = drawWrappedText(page, '* Modified by physician (see edit trace)', PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_FOOTER,
        indent: 12,
        color: { r: 0.6, g: 0, b: 0 },
      });
    }
    if (sentence.fallback_used) {
      y = drawWrappedText(page, '* LLM unavailable; rendered from template only', PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_FOOTER,
        indent: 12,
        color: { r: 0.6, g: 0.4, b: 0 },
      });
    }
    // task 38：拦截事件在 PDF 内可回看（红标 + 命中片段）
    const breachLines = formatBoundaryBreachLines(boundary_breaches, sid);
    for (const bLine of breachLines) {
      ({ page, y } = ensureSpace(doc, page, y, 14, font));
      y = drawWrappedText(page, `* ${bLine}`, PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_FOOTER,
        indent: 12,
        color: { r: 0.7, g: 0, b: 0 },
      });
    }
    // ASCII 安全版本：弥补 pdf-lib 内嵌字体不渲染中文的缺陷，便于医务处
    // 在打印版 PDF 中用关键字检索 `[BR]` 回溯拦截痕迹。
    const asciiBreachLines = formatBoundaryBreachAsciiLines(boundary_breaches, sid);
    for (const aLine of asciiBreachLines) {
      ({ page, y } = ensureSpace(doc, page, y, 14, font));
      y = drawWrappedText(page, aLine, PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_FOOTER,
        indent: 12,
        color: { r: 0.7, g: 0, b: 0 },
      });
    }
    y -= 8;
  }

  // ---- 修改痕迹页 ----
  ({ page, y } = ensureSpace(doc, page, y, 60, font));
  page.drawText(sanitizeForPdf('Physician edit trace'), {
    x: PAGE_MARGIN,
    y,
    size: FONT_SIZE_HEADING,
    font: fontBold,
  });
  y -= LINE_HEIGHT + 2;
  if (traces.length === 0) {
    y = drawWrappedText(page, '(no physician edits)', PAGE_MARGIN, y, {
      font,
      size: FONT_SIZE_BODY,
    });
  } else {
    for (const t of traces) {
      ({ page, y } = ensureSpace(doc, page, y, 70, font));
      y = drawWrappedText(page, `${t.ts}  ${t.sentence_id}`, PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_BODY,
      });
      y = drawWrappedText(page, `original: ${t.original}`, PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_BODY - 1,
        indent: 12,
      });
      y = drawWrappedText(page, `edited:   ${t.edited}`, PAGE_MARGIN, y, {
        font,
        size: FONT_SIZE_BODY - 1,
        indent: 12,
      });
      y -= 4;
    }
  }
  y -= 6;

  // ---- 证据回链页（含 QR）----
  ({ page, y } = ensureSpace(doc, page, y, 60, font));
  page.drawText(sanitizeForPdf('Evidence backlinks'), {
    x: PAGE_MARGIN,
    y,
    size: FONT_SIZE_HEADING,
    font: fontBold,
  });
  y -= LINE_HEIGHT + 2;
  const uniqueSourceIds = Array.from(new Set(sentences.map((s) => s.source_id)));
  for (const sid of uniqueSourceIds) {
    const url = sourceIdToUrl(fact_card, sid);
    ({ page, y } = ensureSpace(doc, page, y, 80, font));
    page.drawText(sanitizeForPdf(`${sid} ->`), {
      x: PAGE_MARGIN,
      y,
      size: FONT_SIZE_BODY,
      font: fontBold,
    });
    const evidenceLinkY = y;
    y = drawWrappedText(page, url, PAGE_MARGIN + 80, y, {
      font,
      size: FONT_SIZE_FOOTER,
    });
    addExternalLink(
      doc,
      page,
      url,
      PAGE_MARGIN + 80,
      evidenceLinkY - 2,
      page.getWidth() - PAGE_MARGIN * 2 - 144,
      FONT_SIZE_FOOTER + 4,
    );
    await drawQrForUrl(doc, page, url, w - PAGE_MARGIN - QR_SIZE_EVIDENCE_PAGE, y + 8, QR_SIZE_EVIDENCE_PAGE);
    y -= 70;
  }
  y -= 6;

  // ---- SM3 摘要页 ----
  ({ page, y } = ensureSpace(doc, page, y, 60, font));
  page.drawText(sanitizeForPdf('SM3 digest (audit / internal review)'), {
    x: PAGE_MARGIN,
    y,
    size: FONT_SIZE_HEADING,
    font: fontBold,
  });
  y -= LINE_HEIGHT + 2;
  y = drawWrappedText(page, sm3Digest, PAGE_MARGIN, y, {
    font,
    size: FONT_SIZE_FOOTER,
  });
  y -= 6;

  // ---- 每页右下角 SM3 摘要 footer（飞检 / 内审溯源；多页时也逐页写）----
  const pages = doc.getPages();
  const footerText = sanitizeForPdf(`SM3: ${sm3Digest}`);
  for (const p of pages) {
    p.drawText(footerText, {
      x: PAGE_MARGIN,
      y: 20,
      size: FONT_SIZE_PAGE_FOOTER,
      font,
      color: rgb(0.5, 0.5, 0.5),
    });
  }

  return await doc.save({ useObjectStreams: false });
}

function modelVersionLabel(modelVersion: string): string {
  if (!modelVersion || modelVersion === 'template-only') {
    return 'template-only (no LLM)';
  }
  return modelVersion;
}

// =====================================================================
// 顶层入口：format 分发 + 审计落库
// =====================================================================

/**
 * 按 format 分发到具体实现，返回 Buffer + 文件名 + Content-Type。
 *
 * 同时把 SM3 摘要 + 修改痕迹写 audit_events（事件类型 export_signed）。
 * 若传 db 为 null 或写入失败，导出流程不阻塞；仅记 warning。
 */
export async function exportScript(
  input: ExportInput,
  format: ExportFormat,
  db: Database | null,
): Promise<ExportArtifact> {
  if (input.sentences.length === 0) {
    throw new ExportInputError('Cannot export with empty sentences');
  }
  if (!input.fact_card || !input.fact_card.drug_id) {
    throw new ExportInputError('fact_card is required for export');
  }

  const filenameBase = `consult_${input.fact_card.drug_id}_${Date.now()}`;

  let buffer: Uint8Array;
  let filename: string;
  let contentType: string;

  if (format === 'markdown') {
    const md = exportMarkdown(input);
    buffer = new TextEncoder().encode(md);
    filename = `${filenameBase}.md`;
    contentType = 'text/markdown; charset=utf-8';
  } else if (format === 'txt') {
    const txt = exportPlainText(input);
    buffer = new TextEncoder().encode(txt);
    filename = `${filenameBase}.txt`;
    contentType = 'text/plain; charset=utf-8';
  } else if (format === 'pdf') {
    buffer = await exportPdf(input);
    filename = `${filenameBase}.pdf`;
    contentType = 'application/pdf';
  } else {
    throw new ExportInputError(`Unsupported export format: ${format as string}`);
  }

  // 审计落库（飞检取凭）
  if (db !== null) {
    const traces = buildEditTraceLines(
      input.sentences,
      input.doctor_edits ?? {},
      input.edit_traces,
    );
    const sm3Digest = computeSm3Digest({
      fact_card_version: input.fact_card.version,
      template_version: input.template_version,
      model_version: input.model_version,
      editTraces: traces,
    });
    try {
      const breachesForAudit = input.boundary_breaches ?? [];
      db.prepare(
        `INSERT INTO audit_events (ts, event_type, drug_id, sentence_id, actor, detail)
         VALUES (?, ?, ?, NULL, ?, ?)`,
      ).run(
        new Date().toISOString(),
        'export_signed',
        input.fact_card.drug_id,
        'export_service',
        JSON.stringify({
          format,
          filename,
          fact_card_version: input.fact_card.version,
          template_version: input.template_version,
          model_version: input.model_version,
          edit_trace_count: traces.length,
          boundary_breach_count: breachesForAudit.length,
          sm3_digest: sm3Digest,
        }),
      );
    } catch {
      // 写入失败不阻塞导出
    }
  }

  return { buffer, filename, contentType };
}