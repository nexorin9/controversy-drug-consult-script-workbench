/**
 * task 26 — Retry mechanism (max 2 attempts) + fallback path 串接 template_engine
 *
 * 验证要点（与 task.json task 26 对齐）：
 *   1) 第 1 次缺 [source=N] → 重试 1 次；第 2 次返回正常 → fallback_used=false / attempts=2
 *   2) 第 1 + 第 2 次都缺 [source=N] → 走 fallback → fallback_used=true / attempts=2
 *   3) fallback 走的 sentences 来自 template_engine.renderDepartment()，
 *      且每条 sentence.fallback_used=true（与 LLM 路径的 false 区分）
 *   4) fallback 标记不影响 5 段齐全与 source_id 命中
 *   5) Ollama 不可用（HTTP 5xx）→ 直接走 fallback，不消耗重试预算
 *
 * 设计：mock fetch 喂预设响应；模板侧用真实 TemplateEngine（基于 config/templates.json），
 * 不再 mock template_engine —— task 26 强调"串接 template_engine"，需要端到端跑通。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LlmAdapter,
  MAX_ATTEMPTS,
  NoSourceIdError,
  SECTION_DELIMITERS,
} from '@backend/services/llm_adapter';
import type {
  FactCard,
  OllamaGenerateResponse,
  PatientProfile,
} from '@shared/types';

// ---------------------------------------------------------------------------
// 1) fixtures — 真实事实卡 + 患者画像（不依赖 mock Ollama）
// ---------------------------------------------------------------------------

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;

const profile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

const baseInput = { factCard: card, patientProfile: profile, department: 'neurology' as const };

// ---------------------------------------------------------------------------
// 2) mock fetch — 按调用顺序喂预设响应
// ---------------------------------------------------------------------------

interface MockFetchCall {
  url: string;
  body: { model: string; prompt: string; stream: boolean };
}

type MockResponse = OllamaGenerateResponse | { __httpError: number; detail: string };

function mockFetchFromScript(script: MockResponse[]): {
  fetchImpl: typeof fetch;
  calls: MockFetchCall[];
} {
  const calls: MockFetchCall[] = [];
  let index = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as Request).url;
    const rawBody = init?.body;
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : {};
    calls.push({ url, body: parsed });

    const next = script[index] ?? script[script.length - 1];
    index += 1;

    if ('__httpError' in next) {
      return new Response(next.detail, { status: next.__httpError });
    }
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

// ---------------------------------------------------------------------------
// 3) 5 段响应文本工厂
// ---------------------------------------------------------------------------

function normalResponseText(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}本次先核对 {{drug_name}} 的公开资料，提醒：{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按公开标签安排 MRI 监测 {{mri_freq}}，并对照 MMSE 22 仅作范围参考 [source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}医保状态 {{cms_status}}，月费用估算 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}请把监测安排 {{mri_freq}} 与替代药物 {{alternative_drug}} 列入问题清单 [source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}今天只整理 {{drug_name}} 的公开事实。{{disclaimer}} [source=disclaimer] [model=qwen2.5:7b]`,
  ].join('\n');
}

function missingSourceResponseText(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}核对 {{drug_name}} 的资料。{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按 MRI 监测安排，对照 MMSE 22。`,
    `${SECTION_DELIMITERS.COVERAGE}医保状态 {{cms_status}}，月费用估算 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测安排 {{mri_freq}} 与替代药物 {{alternative_drug}}。`,
    `${SECTION_DELIMITERS.CLOSING}今天整理 {{drug_name}} 的事实与待确认问题。{{disclaimer}} [source=disclaimer]`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 4) 主测试套件
// ---------------------------------------------------------------------------

describe('LlmAdapter.generate — retry mechanism + fallback to template_engine', () => {
  it('path A: retry-once-succeeds — 第 1 次缺 source → 重试 1 次 → 第 2 次正常 → fallback_used=false / attempts=2', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: normalResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    // 重试预算被消耗：HTTP 调用 2 次
    expect(calls).toHaveLength(2);

    // LLM 路径成功：fallback 未使用
    expect(result.fallback_used).toBe(false);
    expect(result.attempts).toBe(2);

    // 5 段齐全、每句带 source、无 fallback 标记
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.source_id).not.toBe('');
      expect(sentence.fallback_used).toBe(false);
      expect(sentence.model_version).toBe('qwen2.5:7b');
    }

    // 模型版本从第 2 次响应里来
    expect(result.model_version).toBe('qwen2.5:7b');
  });

  it('path B: retry-still-missing → fallback → fallback_used=true / attempts=2 / 每句 fallback_used=true', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    // 重试预算耗尽：HTTP 调用 2 次
    expect(calls).toHaveLength(MAX_ATTEMPTS);
    expect(result.attempts).toBe(MAX_ATTEMPTS);

    // fallback 启用
    expect(result.fallback_used).toBe(true);

    // fallback 走 template_engine —— 5 段齐全、source 命中事实卡字段
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.fallback_used).toBe(true);
      expect(sentence.source_id).not.toBe('');
    }

    // fallback 路径拿到的文本与 LLM 路径不同 —— 必须包含 drug_name（事实卡字段），
    // 表明它真的走过了 template_engine.renderDepartment()，不是 LLM 原文复读
    expect(result.sentences[0].text).toContain(card.payload.drug_name);
    expect(result.sentences[0].step_id).toBe('opening');
  });

  it('path C: Ollama HTTP 5xx → fallback_used=true（不消耗 retry budget）', async () => {
    // 只有 1 次 503；OllamaClient 内部已重试 1 次（HTTP_MAX_ATTEMPTS=2），
    // 但 LLM 层的"source-id 重试"一次都没启动 —— attempt=1 来自 OllamaClient.generate()
    const { fetchImpl, calls } = mockFetchFromScript([
      { __httpError: 503, detail: 'service unavailable' },
      { __httpError: 503, detail: 'service unavailable' },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    // 走 fallback
    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.fallback_used).toBe(true);
      expect(sentence.source_id).not.toBe('');
    }

    // Ollama 不可用：原始 prompt 必须至少被尝试调用（证明 fallback 不是因为 use_llm=false 触发）
    expect(calls.length).toBeGreaterThan(0);
  });

  it('path D: throwOnNoSource=true + retry-still-missing → 抛 NoSourceIdError 含 sectionIds', async () => {
    const { fetchImpl } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl, throwOnNoSource: true });

    await expect(adapter.generate(baseInput)).rejects.toBeInstanceOf(NoSourceIdError);

    // 验证 error 携带 sectionIds + attempts
    let caught: unknown;
    try {
      await adapter.generate(baseInput);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NoSourceIdError);
    const noSource = caught as NoSourceIdError;
    expect(noSource.attempts).toBe(MAX_ATTEMPTS);
    // missingSourceResponseText() 缺 source 的段：mechanism / monitoring
    expect(noSource.sectionIds.sort()).toEqual(['mechanism', 'monitoring']);
  });

  it('path E: use_llm=false 跳过 HTTP，直接 fallback_to_template（验证串接本身）', async () => {
    // 空 script：fetch 永远不应被调用
    const { fetchImpl, calls } = mockFetchFromScript([]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate({ ...baseInput, use_llm: false });

    expect(calls).toHaveLength(0);
    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(0);
    expect(result.model_version).toBe('disabled');
    expect(result.sentences).toHaveLength(5);

    // 串接正确：fallback 出来的文本来自 template_engine，包含 drug_name
    expect(result.sentences[0].text).toContain(card.payload.drug_name);
  });

  it('path F: fallback 标记与 LLM 标记严格区分（LLM 成功句 fallback_used=false，fallback 句 fallback_used=true）', async () => {
    // 跑两次：一次 LLM 成功，一次 retry-still-missing → fallback；
    // 比较两条 path 的 sentences[0].fallback_used
    const { fetchImpl: fetchImpl1 } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: normalResponseText(), done: true },
    ]);
    const llmResult = await new LlmAdapter({ fetchImpl: fetchImpl1 }).generate(baseInput);

    const { fetchImpl: fetchImpl2 } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]);
    const fallbackResult = await new LlmAdapter({ fetchImpl: fetchImpl2 }).generate(baseInput);

    expect(llmResult.sentences[0].fallback_used).toBe(false);
    expect(fallbackResult.sentences[0].fallback_used).toBe(true);

    // 顶层 fallback_used 字段也对齐
    expect(llmResult.fallback_used).toBe(false);
    expect(fallbackResult.fallback_used).toBe(true);
  });
});
