/**
 * M3 本地 LLM 适配层 — Ollama HTTP + 5 段硬分隔 + 强制 [source=N] 证据回链 + fallback。
 *
 * 职责（与 task.json task 6 对齐）：
 *   1) Ollama HTTP 客户端（POST /api/generate）— 30s timeout + 单次重试
 *   2) 5 段硬分隔 prompt 拼装（|###OPENING###|…|###CLOSING###|）
 *   3) 输出解析（[source=N] 正则抽取 + section_id 校验）
 *   4) 重试：缺 source → 重新调一次，仍缺 → 抛 NoSourceIdError（调用方决策是否 fallback）
 *   5) fallback：Ollama 不可用 → 调 template_engine.renderDepartment() 拿纯模板
 *   6) 边界：本模块不出诊疗建议 / 不出剂量 / 不替医生判定 — 见 prompt 末尾硬约束
 *
 * 设计原则（与 project CLAUDE.md 对齐）：
 *   - LLM 仅做草稿；句句必须带 [source=N] 证据回链，否则不可信
 *   - LLM 不可用 → 自动回退纯模板（fallback_used=true），UI 不阻塞
 *   - 任何 LLM 输出经 boundary_guard（task 7）二次拦截；本任务不调用 boundary_guard
 *
 * 注意：每次 generate() 通过 llm_traces writer 写一条调用级审计记录，只持久化 hash 与计数。
 */

import { createHash } from 'node:crypto';
import {
  TemplateEngine,
} from './template_engine.js';
import { llmTraceWriter, type LlmTraceWriter } from './llm_traces.js';
import type {
  DepartmentVariant,
  FactCard,
  LlmGenerateResult,
  LlmParseResult,
  OllamaGenerateResponse,
  ParsedSection,
  PatientProfile,
  ScriptSentence,
  Template,
} from '../../shared/types.js';

// =====================================================================
// 1. 错误类型
// =====================================================================

export class OllamaUnavailableError extends Error {
  public override readonly cause?: unknown;

  public constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'OllamaUnavailableError';
    this.cause = cause;
  }
}

export class TimeoutError extends Error {
  public readonly timeoutMs: number;

  public constructor(timeoutMs: number) {
    super(`Ollama request timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class NoSourceIdError extends Error {
  public readonly sectionIds: string[];
  public readonly attempts: number;

  public constructor(sectionIds: string[], attempts: number) {
    super(
      `LLM response missing [source=N] for sections [${sectionIds.join(', ')}] after ${attempts} attempt(s)`,
    );
    this.name = 'NoSourceIdError';
    this.sectionIds = sectionIds;
    this.attempts = attempts;
  }
}

// =====================================================================
// 2. 常量
// =====================================================================

/** 5 段硬分隔符 — 顺序固定，与 templates.json step_id 一一对应。 */
export const SECTION_DELIMITERS = {
  OPENING: '|###OPENING###|',
  MECHANISM: '|###MECHANISM###|',
  COVERAGE: '|###COVERAGE###|',
  MONITORING: '|###MONITORING###|',
  CLOSING: '|###CLOSING###|',
} as const;

const SECTION_ORDER: ReadonlyArray<keyof typeof SECTION_DELIMITERS> = [
  'OPENING',
  'MECHANISM',
  'COVERAGE',
  'MONITORING',
  'CLOSING',
];

const SECTION_TO_STEP_ID: Record<keyof typeof SECTION_DELIMITERS, Template['step_id']> = {
  OPENING: 'opening',
  MECHANISM: 'mechanism',
  COVERAGE: 'coverage',
  MONITORING: 'monitoring',
  CLOSING: 'closing',
};

/** 默认 Ollama 模型 — 配置可通过 env MODEL_NAME 覆盖（task 12 才完整接入 config 层）。 */
export const DEFAULT_MODEL = process.env.MODEL_NAME ?? 'qwen2.5:7b';

/** Ollama HTTP 默认端点 — 同上由 env 覆盖。 */
export const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';

/** 单次 HTTP 请求超时 — 30s 与 task 23 一致。 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** 重试上限 — 任务描述要求"重试 1 次"。 */
export const MAX_ATTEMPTS = 2;

/**
 * HTTP 层重试上限（独立于 evidence back-link 重试）：
 *   - 1 次重试：网络抖动 / Ollama 短暂 5xx / 短暂 timeout 走 2 次后放弃
 *   - 与 LlmAdapter 内的 source-id 重试（也是 MAX_ATTEMPTS=2）独立计数 —
 *     一次完整 generate() 理论上最多调用 HTTP 2 次 × 2 次 source-id 重试 = 4 次 HTTP
 */
export const HTTP_MAX_ATTEMPTS = 2;

/** [source=N] 全局正则 — N 匹配 1-32 个字母 / 数字 / 下划线（与 placeholder key 风格一致）。 */
const SOURCE_REGEX = /\[source=([a-zA-Z0-9_]{1,32})\]/g;

/** [source=N] 单次正则 — 取首个匹配；stripTrailingSourceTag / 已知 source_id 复用。无 /g 标志以避免 lastIndex 状态泄漏。 */
const SOURCE_FIRST_REGEX = /\[source=([a-zA-Z0-9_]{1,32})\]/;

/** [model=N] 可选 — 用于让 LLM 自报模型版本；非必需。 */
const MODEL_REGEX = /\[model=([\w.\-:]{1,64})\]/;

// =====================================================================
// 3. 公共类型 — Adapter 配置
// =====================================================================

export interface LlmAdapterConfig {
  /** Ollama 端点；默认 DEFAULT_OLLAMA_URL。 */
  ollamaUrl?: string;
  /** 模型名；默认 DEFAULT_MODEL。 */
  model?: string;
  /** 单次 HTTP 超时（ms）；默认 30000。 */
  timeoutMs?: number;
  /** fetch 实现 — 测试可注入 mock。默认 globalThis.fetch。 */
  fetchImpl?: typeof fetch;
  /** OllamaClient 实例 — 测试可直接注入 mock 客户端。 */
  client?: OllamaClient;
  /** TemplateEngine 实例 — 测试可注入。默认 new TemplateEngine()。 */
  templateEngine?: TemplateEngine;
  /** 是否在 fallback 路径里把 parseFailures 信息也保留 — 测试用。 */
  throwOnNoSource?: boolean;
  /** 调用级 trace writer；默认写入 SQLite llm_traces，测试可注入内存替身。 */
  traceWriter?: LlmTraceWriter;
}

export interface GenerateInput {
  factCard: FactCard;
  patientProfile: PatientProfile;
  department: DepartmentVariant;
  /** use_llm=false 时直接走 fallback 路径，绕过 HTTP 调用。 */
  use_llm?: boolean;
}

// =====================================================================
// 4. Ollama HTTP 客户端
// =====================================================================

export interface OllamaClientOptions {
  ollamaUrl?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OllamaRequest {
  prompt: string;
  model?: string;
  stream?: boolean;
}

/**
 * Thin wrapper around `POST {ollamaUrl}/api/generate`.
 *
 * - 30s timeout（AbortController + AbortSignal.timeout）
 * - HTTP 5xx / 网络错误 → OllamaUnavailableError
 * - HTTP 4xx → OllamaUnavailableError（Ollama 4xx 通常是模型不存在）
 * - response 字段缺失或非字符串 → OllamaUnavailableError
 */
export class OllamaClient {
  public readonly ollamaUrl: string;
  public readonly model: string;
  public readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: OllamaClientOptions = {}) {
    this.ollamaUrl = options.ollamaUrl ?? DEFAULT_OLLAMA_URL;
    this.model = options.model ?? DEFAULT_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new OllamaUnavailableError('No fetch implementation available in this runtime');
    }
  }

  public get endpoint(): string {
    return `${this.ollamaUrl.replace(/\/+$/, '')}/api/generate`;
  }

  public async generate(prompt: string, overrides: Partial<OllamaRequest> = {}): Promise<OllamaGenerateResponse> {
    const body = {
      model: overrides.model ?? this.model,
      prompt,
      stream: overrides.stream ?? false,
    };

    let lastTransportError: OllamaUnavailableError | TimeoutError | undefined;

    for (let attempt = 1; attempt <= HTTP_MAX_ATTEMPTS; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          lastTransportError = new TimeoutError(this.timeoutMs);
        } else {
          lastTransportError = new OllamaUnavailableError(
            `Ollama request failed: ${(error as Error).message ?? String(error)}`,
            error,
          );
        }
        if (attempt < HTTP_MAX_ATTEMPTS) {
          continue;
        }
        throw lastTransportError;
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        lastTransportError = new OllamaUnavailableError(
          `Ollama returned HTTP ${response.status}: ${detail.slice(0, 200)}`,
        );
        if (attempt < HTTP_MAX_ATTEMPTS) {
          continue;
        }
        throw lastTransportError;
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        // 服务端返回成功但 JSON 损坏 — 不重试（重试也是同样坏数据）
        throw new OllamaUnavailableError('Ollama response is not valid JSON', error);
      }

      if (!isOllamaGenerateResponse(json)) {
        // 服务端返回成功但缺关键字段 — 不重试（同样的 schema 问题）
        throw new OllamaUnavailableError('Ollama response missing required fields (model/response/done)');
      }

      return json;
    }

    // 理论上循环内已经 throw；这里是给 TypeScript 类型守卫兜底
    throw lastTransportError ?? new OllamaUnavailableError('Ollama request failed after retries');
  }
}

function isOllamaGenerateResponse(value: unknown): value is OllamaGenerateResponse {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.model === 'string' &&
    typeof v.response === 'string' &&
    typeof v.done === 'boolean'
  );
}

// =====================================================================
// 5. Prompt 拼装
// =====================================================================

/**
 * 5 段硬分隔 prompt 拼装。
 *
 * 设计：
 *   - 每段前注入对应事实卡字段（drug_name / disclaimer / mri_freq 等），让 LLM 有据可依
 *   - 末尾硬约束：
 *       * 每句末尾必须带 [source=N]
 *       * 不出诊疗建议 / 不出剂量 / 不替医生判定
 *       * 中英文均可，但句子必须完整可独立阅读
 *   - N 与事实卡字段的映射在 prompt 注释中显式给出，避免 LLM 瞎填
 *
 * 注意：本函数纯字符串拼装；不调 Ollama。测试可独立验证。
 */
export function buildPrompt(input: {
  factCard: FactCard;
  department: DepartmentVariant;
  patientProfile: PatientProfile;
}): string {
  const { factCard, department, patientProfile } = input;
  const payload = factCard.payload;

  const block = (section: keyof typeof SECTION_DELIMITERS, hint: string): string => {
    return `${SECTION_DELIMITERS[section]}\n${hint}\n`;
  };

  const header = [
    '你是一名医患告知脚本的草稿助手。下面给出 5 段对话骨架，每段都需要你基于事实卡内容生成一段中文/中英混排的脚手架句子。',
    '事实卡字段：',
    `- drug_name = ${payload.drug_name}`,
    `- indication = ${payload.indication}`,
    `- mmse_required = ${payload.mmse_required.min}-${payload.mmse_required.max}`,
    `- mri_monitoring.frequency = ${payload.mri_monitoring.frequency}`,
    `- adverse_events.aria_e = ${payload.adverse_events.aria_e}`,
    `- adverse_events.aria_h = ${payload.adverse_events.aria_h}`,
    `- monthly_cost_usd_estimate = ${payload.monthly_cost_usd_estimate}`,
    `- alternative_drug = ${payload.alternative_drug}`,
    `- cms_status = ${factCard.cms_status}`,
    `- fda_status = ${factCard.fda_status}`,
    `- disclaimer = ${payload.disclaimer}`,
    `患者信息：MMSE = ${patientProfile.mmse_score}；家庭决策 = ${patientProfile.family_decision ?? '未填'}；医保 = ${patientProfile.insurance_status ?? '未填'}；科室 = ${department}`,
    '',
    '每段要求：',
    '1. 只整理事实卡中的公开资料，不引入额外判断。',
    '2. 每段输出 1 句完整可独立阅读的话，末尾必须带 [source=N] 引用本卡字段的 key（drug_name / mri_freq / mmse_score / cms_status / monthly_cost / alternative_drug / disclaimer 等）。',
    '3. 严格禁止：',
    '   - 输出任何诊疗建议（含 "建议尝试 / 推荐使用 / 该药对你有效 / 应该服用 / recommended dose / you should take" 等）；',
    '   - 输出任何具体剂量或用药频次（含 "10mg / 每日 X 次 / 每次 1 片" 等数字 + 单位组合）；',
    '   - 以医生身份替医生判定（含 "我作为医生 / 医生认为 / my diagnosis is / I prescribe" 等）。',
    '4. 中英文均可，但句子必须完整、可独立阅读。',
    '',
    '5 段分隔符顺序（必须严格按此顺序输出，且每段只写一句）：',
    '',
  ].join('\n');

  const sections = [
    block('OPENING', '【开场】介绍本次核对的事实时使用 drug_name 与 disclaimer。'),
    block('MECHANISM', '【机制/监测说明】说明 MRI 监测安排时使用 mri_freq，并可对照 mmse_score（仅作事实卡范围对照）。'),
    block('COVERAGE', '【费用/报销】说明 cms_status 与 monthly_cost 时引用两个 source。'),
    block('MONITORING', '【监测/替代药】把 mri_freq 与 alternative_drug 列入问题清单。'),
    block('CLOSING', '【收尾】复述 drug_name 并附 disclaimer。'),
  ].join('\n');

  return header + sections;
}

// =====================================================================
// 6. 输出解析
// =====================================================================

/**
 * 按 5 段硬分隔符切分 LLM 输出，并抽取每段的 [source=N] / [model=N]。
 *
 * 解析策略：
 *   - 按 |###SECTION###| 分隔符切分（包含边界：分隔符前/后空白被 trim）
 *   - 每段内查找第一个 [source=…] 匹配；找不到 → 记入 parseFailures
 *   - 整段响应里查找第一个 [model=…] 匹配；找不到 → 使用 fallbackModel（默认 DEFAULT_MODEL）
 *   - 若某段含 2+ 个 [source=…] → 仅取第一个作 source_id，剩余项通过 console.warn 告警
 *
 * 边界：
 *   - LLM 偶尔在分隔符前后加空行或 markdown 围栏；用 trim() 兼容
 *   - 段数 != 5 → 仍按 tokens[1..5] 取 5 段；缺则视为空字符串
 */
export function parseLlmResponse(rawText: string, fallbackModel = DEFAULT_MODEL): LlmParseResult {
  const trimmed = rawText.trim();
  const segments = splitByDelimiters(trimmed);
  const modelMatch = MODEL_REGEX.exec(trimmed);

  const sections: ParsedSection[] = [];
  const parseFailures: string[] = [];

  for (let i = 0; i < SECTION_ORDER.length; i += 1) {
    const sectionKey = SECTION_ORDER[i];
    const stepId = SECTION_TO_STEP_ID[sectionKey];
    const text = (segments[i] ?? '').trim();

    // 全局扫描所有 [source=…] —— 既取首个作为 source_id，也用于检测「多余 source」告警
    const allSourceMatches = text.match(SOURCE_REGEX) ?? [];
    const firstMatchExec = allSourceMatches.length > 0 ? SOURCE_FIRST_REGEX.exec(allSourceMatches[0] as string) : null;
    const sourceId: string | null = firstMatchExec !== null ? (firstMatchExec[1] ?? null) : null;

    if (allSourceMatches.length > 1) {
      console.warn(
        `[llm_adapter] section "${stepId}" carries multiple [source=…] tags (${allSourceMatches.length}); ` +
          `keeping first (${sourceId ?? 'null'}), extras ignored: ${allSourceMatches.slice(1).join(', ')}`,
      );
    }

    sections.push({
      step_id: stepId,
      order: i + 1,
      text,
      source_id: sourceId,
    });

    if (sourceId === null) {
      parseFailures.push(stepId);
    }
  }

  return {
    rawText,
    modelVersion: modelMatch !== null ? modelMatch[1] : fallbackModel,
    sections,
    parseFailures,
  };
}

function splitByDelimiters(text: string): string[] {
  const pattern = new RegExp(
    `\\|###(${SECTION_ORDER.join('|')})###\\|`,
    'g',
  );

  const tokens: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const [whole] = match;
    const start = match.index + whole.length;
    tokens.push(text.slice(cursor, match.index));
    cursor = start;
  }
  tokens.push(text.slice(cursor));

  // tokens[0] 是开头（OPENING 之前，可能为空）；tokens[1..5] 是 5 段内容；tokens[6] 是 CLOSING 之后
  return tokens.slice(1, 6);
}

// =====================================================================
// 7. 主入口 generate() — 重试 + fallback
// =====================================================================

/**
 * 生成 5 段医患告知脚手架。
 *
 * 流程：
 *   1) use_llm=false → 直接 fallbackToTemplate()，不调 HTTP
 *   2) 调 OllamaClient.generate(buildPrompt(...))
 *   3) parseLlmResponse → 若全 5 段带 source → 返回 ScriptSentence[]
 *   4) 有 parseFailures → 重试 1 次（同一 prompt 重发）
 *   5) 重试仍缺 → 抛 NoSourceIdError（throwOnNoSource=true 时）；
 *                 默认 throwOnNoSource=false → 自动 fallbackToTemplate()
 *   6) Ollama 不可用（HTTP 5xx / 超时 / 网络错）→ 直接 fallbackToTemplate()
 *
 * 副作用：每次调用写一条 llm_traces（prompt/response 仅存 SHA-256 hash）。
 */
export class LlmAdapter {
  private readonly client: OllamaClient;
  private readonly templateEngine: TemplateEngine;
  private readonly throwOnNoSource: boolean;
  private readonly traceWriter: LlmTraceWriter;

  public constructor(config: LlmAdapterConfig = {}) {
    this.client = config.client ?? new OllamaClient({
      ollamaUrl: config.ollamaUrl,
      model: config.model,
      timeoutMs: config.timeoutMs,
      fetchImpl: config.fetchImpl,
    });
    this.templateEngine = config.templateEngine ?? new TemplateEngine();
    this.throwOnNoSource = config.throwOnNoSource ?? false;
    this.traceWriter = config.traceWriter ?? llmTraceWriter;
  }

  public async generate(input: GenerateInput): Promise<LlmGenerateResult> {
    const startedAt = performance.now();
    const prompt = buildPrompt(input);
    let responseForHash = '';
    let sourceIdCount = 0;
    let modelVersion = input.use_llm === false ? 'disabled' : DEFAULT_MODEL;
    let traceWritten = false;

    const recordTrace = (fallbackUsed: boolean): void => {
      if (traceWritten) return;
      traceWritten = true;
      this.traceWriter.insertTrace({
        drug_id: input.factCard.drug_id,
        model_version: modelVersion,
        prompt_hash: hashPrompt(prompt),
        response_hash: hashResponse(responseForHash),
        source_id_count: sourceIdCount,
        fallback_used: fallbackUsed,
        latency_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    };

    const finish = (result: LlmGenerateResult): LlmGenerateResult => {
      modelVersion = result.model_version;
      if (result.fallback_used) {
        // 模板 fallback 阶段：以前一轮解析的 source_id_count 不再准确，
        // 改为按最终 sentences 重算，确保 trace 反映真实回链情况。
        responseForHash = JSON.stringify(result.sentences);
        sourceIdCount = result.sentences.filter((sentence) => sentence.source_id !== '').length;
      }
      recordTrace(result.fallback_used);
      return result;
    };

    try {
      const useLlm = input.use_llm !== false;
      if (!useLlm) {
        return finish(this.fallbackResult(input, 0, 'disabled', true));
      }

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          const raw = await this.client.generate(prompt);
          responseForHash = raw.response;
          modelVersion = raw.model;
          const parsed = parseLlmResponse(raw.response, raw.model);
          sourceIdCount = parsed.sections.filter((section) => section.source_id !== null).length;
          modelVersion = parsed.modelVersion;

          if (parsed.parseFailures.length === 0) {
            return finish({
              sentences: parsed.sections.map((section) => this.toSentence(section, input, parsed.modelVersion, false)),
              fallback_used: false,
              attempts: attempt,
              model_version: parsed.modelVersion,
            });
          }

          // 有缺 source 的段；如果是最后一次尝试 → 决定抛错或 fallback
          if (attempt === MAX_ATTEMPTS) {
            if (this.throwOnNoSource) {
              throw new NoSourceIdError(parsed.parseFailures, attempt);
            }
            return finish(this.fallbackResult(input, attempt, parsed.modelVersion, true));
          }
        } catch (error) {
          if (error instanceof TimeoutError || error instanceof OllamaUnavailableError) {
            // Ollama 不可用 → 直接 fallback（不再抛，避免阻塞 UI）
            return finish(this.fallbackResult(input, attempt, DEFAULT_MODEL, true));
          }
          throw error;
        }
      }

      // 循环意外退出（理论上不会到达；保守 fallback）
      return finish(this.fallbackResult(input, MAX_ATTEMPTS, DEFAULT_MODEL, true));
    } catch (error) {
      // 即使调用方选择抛出 NoSourceIdError，也保留失败 trace，便于复盘缺失证据段。
      recordTrace(false);
      throw error;
    }
  }

  /**
   * 纯模板 fallback — use_llm=false / Ollama 不可用 / 重试用尽时调用。
   *
   * 把 template_engine.renderDepartment 的 RenderedTemplate[] 转为 ScriptSentence[]，
   * source_id 取 source_field 末段（如 payload.drug_name → drug_name），便于 SentenceCard
   * 的 SourceLinkBadge 跳转。
   */
  public fallbackToTemplate(input: Pick<GenerateInput, 'factCard' | 'patientProfile' | 'department'>): ScriptSentence[] {
    const rendered = this.templateEngine.renderDepartment(input.department, input.factCard, input.patientProfile);
    return rendered.map((entry) => ({
      step_id: entry.step_id,
      order: entry.order,
      dept_variant: entry.dept_variant,
      text: stripTrailingSourceTag(entry.text).cleaned,
      source_id: pickSourceKey(entry.source_field),
      source_field: entry.source_field,
      fallback_used: true,
    }));
  }

  private fallbackResult(
    input: GenerateInput,
    attempts: number,
    modelVersion: string,
    fallbackUsed: boolean,
  ): LlmGenerateResult {
    return {
      sentences: this.fallbackToTemplate(input),
      fallback_used: fallbackUsed,
      attempts,
      model_version: modelVersion,
    };
  }

  private toSentence(
    section: ParsedSection,
    input: GenerateInput,
    modelVersion: string,
    fallbackUsed: boolean,
  ): ScriptSentence {
    const { cleaned, sourceId } = stripTrailingSourceTag(section.text, section.source_id);

    return {
      step_id: section.step_id,
      order: section.order,
      dept_variant: input.department,
      text: cleaned,
      source_id: sourceId ?? '',
      source_field: '',
      model_version: modelVersion,
      fallback_used: fallbackUsed,
    };
  }
}

/**
 * 把 text 末尾的 [source=…] 标签剥掉，并返回剩余文本 + source key。
 * 如果已知 source_id（如解析器已识别），优先使用；否则从正则匹配。
 *
 * 注：用 SOURCE_FIRST_REGEX（无 /g）而非 SOURCE_REGEX（有 /g）：
 * 全局正则的 exec 是有状态的（保留 lastIndex），跨多个文本会残留导致漏匹配。
 */
export function stripTrailingSourceTag(
  text: string,
  knownSourceId: string | null = null,
): { cleaned: string; sourceId: string | null } {
  const match = SOURCE_FIRST_REGEX.exec(text);
  if (match === null) {
    return { cleaned: text.trim(), sourceId: knownSourceId };
  }
  const cleaned = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
  return { cleaned, sourceId: knownSourceId ?? match[1] };
}

function pickSourceKey(sourceField: string): string {
  const segments = sourceField.split('.');
  return segments[segments.length - 1] ?? sourceField;
}

// =====================================================================
// 8. 工具：算 prompt / response hash（供 task 27 落 llm_traces 用）
// =====================================================================

export function hashPrompt(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}

export function hashResponse(response: string): string {
  return createHash('sha256').update(response, 'utf8').digest('hex');
}

// =====================================================================
// 9. 单例
// =====================================================================

export const llmAdapter = new LlmAdapter();