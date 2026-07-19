import { PlaceholderType } from './placeholder_types';

export { PlaceholderType } from './placeholder_types';

/**
 * 事实卡领域类型。
 *
 * payload 保留公开来源的结构化字段，渲染器只消费这些字段，不承载患者可识别信息。
 */
export interface FactCardPayload {
  drug_name: string;
  indication: string;
  mmse_required: {
    min: number;
    max: number;
  };
  mri_monitoring: {
    frequency: string;
    interval_weeks?: number;
  };
  adverse_events: {
    aria_e: string;
    aria_h: string;
    other: string[];
  };
  monthly_cost_usd_estimate: number;
  alternative_drug: string;
  disclaimer: string;
}

export type FdaStatus = 'accelerated_approval' | 'approved' | 'withdrawn';
export type CmsStatus = 'covered_with_conditions' | 'not_covered' | 'local_only';

export interface FactCard {
  drug_id: string;
  version: number;
  fda_label_url: string;
  cms_ncd_url: string;
  fda_status: FdaStatus;
  cms_status: CmsStatus;
  payload: FactCardPayload;
  updated_at: string;
  ttl_days: number;
  is_active?: boolean;
}

export interface StoredFactCard extends FactCard {
  isExpired: boolean;
}

export type DepartmentVariant = 'neurology' | 'memory_clinic';

export interface Placeholder {
  key: string;
  type: PlaceholderType;
  /** Dotted path into FactCard, used for evidence backlink validation. */
  fact_card_field: string;
}

export interface Template {
  step_id: 'opening' | 'mechanism' | 'coverage' | 'monitoring' | 'closing';
  order: number;
  template_text: string;
  placeholders: Placeholder[];
  required_source_field: string;
  dept_variant: DepartmentVariant;
}

export interface PatientProfile {
  mmse_score: number;
  family_decision?: string;
  insurance_status?: string;
}

export interface RenderedTemplate {
  step_id: Template['step_id'];
  order: number;
  dept_variant: DepartmentVariant;
  text: string;
  source_field: string;
}

/**
 * M3 脚手架编辑器页消费的句子结构。
 *
 * - `text` 已渲染（Handlebars 替换占位符）；`source_id` 是模板第一个 placeholder 的 key，
 *   与事实卡字段一一对应（与 template_engine 渲染结果同口径）。
 * - `fallback_used` 标记本次生成是否走了纯模板 fallback（true = 没用 LLM）。
 * - `boundary_breaches` 由 boundary_guard（task 7）填充，本任务不消费。
 */
export interface ScriptSentence {
  step_id: Template['step_id'];
  order: number;
  dept_variant: DepartmentVariant;
  text: string;
  source_id: string;
  source_field: string;
  model_version?: string;
  fallback_used: boolean;
}

/**
 * M3 LLM 适配层内部用的解析结果。
 *
 * `sections` 按 5 段硬分隔符切分；`parseFailures` 记录缺 [source=N] 的 section_id，
 * 供 retry / fallback 决策使用。`rawText` 保留原始响应便于审计。
 */
export interface LlmParseResult {
  rawText: string;
  modelVersion: string;
  sections: ParsedSection[];
  parseFailures: string[];
}

export interface ParsedSection {
  step_id: Template['step_id'];
  order: number;
  text: string;
  source_id: string | null;
}

/**
 * Ollama /api/generate 响应体裁剪字段。
 *
 * Ollama 0.4.x 返回 JSON: { model, response, done, ... }。这里只取我们关心的字段，
 * 避免依赖 Ollama 全量响应结构变化。
 */
export interface OllamaGenerateResponse {
  model: string;
  response: string;
  done: boolean;
  done_reason?: string;
}

/**
 * generate() 的最终返回。每次 generate 必返回 5 句（即使 fallback）。
 */
export interface LlmGenerateResult {
  sentences: ScriptSentence[];
  fallback_used: boolean;
  attempts: number;
  model_version: string;
}

// =====================================================================
// M6 强制边界守护（boundary_guard）领域类型
//
// 三道规则：
//   1) no_treatment_advice — 不输出诊疗建议（指令性措辞）
//   2) no_dosage          — 不输出剂量（数字+单位 或 频次）
//   3) no_doctor_judgment — 不替医生判定（医生第一人称/角色扮演）
//
// 命中后写入 audit_events（event_type = boundary_breach），UI 显示红条，
// 后端返回 422（见 task 36）。当前仅做检测与日志，HTTP 422 映射留给 task 36。
// =====================================================================

export type BoundaryBreachType =
  | 'no_treatment_advice'
  | 'no_dosage'
  | 'no_doctor_judgment';

/**
 * 单条规则：包含 ID、意图说明、中英文若干变体正则。
 *
 * 每个规则的 `patterns` 为「任一命中即视为越界」的或集；规则集中存放在
 * config/rules.ts，便于人工审计与回滚。
 */
export interface BoundaryRule {
  type: BoundaryBreachType;
  /** 简明意图说明（中文），供 UI 红条与审计展示。 */
  intent: string;
  /** 正则列表（任意一条命中即视为越界）。 */
  patterns: RegExp[];
}

/**
 * 命中结果：定位到句 + 步 + 命中的子串与匹配到的 pattern 索引。
 *
 * `sentence_id` 形式为 `${step_id}#${order}`（与 ScriptSentence 一一对应，
 * 便于 UI 用 source_id 在 SentenceCard 上画红框）。`matched` 是原文中
 * 命中的字符串，UI 可高亮显示。
 */
export interface BoundaryBreach {
  type: BoundaryBreachType;
  rule_intent: string;
  sentence_id: string;
  step_id: Template['step_id'];
  order: number;
  matched: string;
  /** 命中的 pattern 在 rules[].patterns 里的索引（0-based）。 */
  pattern_index: number;
}

/**
 * check() 返回结构：是否清白 + 全部命中条目。
 *
 * `clean = breaches.length === 0`。调用方据此决定是否抛 BoundaryBreachError
 * 或继续走 PDF 导出标注。
 */
export interface BoundaryCheckResult {
  clean: boolean;
  breaches: BoundaryBreach[];
}
