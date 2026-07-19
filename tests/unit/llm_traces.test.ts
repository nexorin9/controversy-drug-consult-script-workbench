/**
 * task 27 — llm_traces 落库 + SHA-256 hash + fallback_used 标记
 *
 * 覆盖：
 *   1) generate() 正常路径 → 写 1 条 trace，hash 字段为 64 位 hex，fallback_used=false
 *   2) generate() fallback 路径（重试用尽）→ 写 1 条 trace，fallback_used=true
 *   3) generate() HTTP 5xx 路径 → 写 1 条 trace，fallback_used=true
 *   4) generate() throwOnNoSource=true + 抛错 → 写 1 条 trace，且上层仍能收到错误
 *   5) insertTrace 参数校验：非法 hash / 非整数计数 / 空 drug_id 抛错
 *   6) listTraces(drug_id) 过滤 + 时间倒序
 *
 * 设计：使用真实 better-sqlite3 内存库（resetDbForTest），确保落库 SQL 正确。
 *       traceWriter 默认注入；不依赖文件库。
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  closeDb,
  resetDbForTest,
  type Database as DBType,
} from '@backend/services/db_client';
import { LlmAdapter, hashPrompt, hashResponse, NoSourceIdError, SECTION_DELIMITERS } from '@backend/services/llm_adapter';
import { insertTrace, listTraces } from '@backend/services/llm_traces';
import type { FactCard, OllamaGenerateResponse, PatientProfile } from '@shared/types';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let db: DBType;

beforeEach(() => {
  db = resetDbForTest();
});

afterEach(() => {
  closeDb();
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;
const profile: PatientProfile = { mmse_score: 22, family_decision: 'shared', insurance_status: 'covered' };
const baseInput = { factCard: card, patientProfile: profile, department: 'neurology' as const };

// ---------------------------------------------------------------------------
// mock fetch helper
// ---------------------------------------------------------------------------

type MockResponse = OllamaGenerateResponse | { __httpError: number; detail: string };

function mockFetchFromScript(script: MockResponse[]): typeof fetch {
  let index = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    void input; void init;
    const next = script[index] ?? script[script.length - 1];
    index += 1;
    if (next && '__httpError' in next) {
      return new Response(next.detail, { status: next.__httpError });
    }
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

function normalResponseText(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}核对 {{drug_name}} 的资料。{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按 MRI 监测安排 {{mri_freq}}。 [source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}医保 {{cms_status}}，月费 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测 {{mri_freq}} 与替代药 {{alternative_drug}} [source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}复述 {{drug_name}}。{{disclaimer}} [source=disclaimer] [model=qwen2.5:7b]`,
  ].join('\n');
}

function missingSourceResponseText(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}核对 {{drug_name}}。{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按 MRI 监测安排。`,
    `${SECTION_DELIMITERS.COVERAGE}医保 {{cms_status}}，月费 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测 {{mri_freq}} 与替代药 {{alternative_drug}}。`,
    `${SECTION_DELIMITERS.CLOSING}复述 {{drug_name}}。{{disclaimer}} [source=disclaimer]`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 1) 落库 + hash
// ---------------------------------------------------------------------------

describe('llm_traces — generate() 写入调用级 trace', () => {
  it('正常路径: 5 段全带 source → fallback_used=false, source_id_count=5', async () => {
    const adapter = new LlmAdapter({ fetchImpl: mockFetchFromScript([{ model: 'qwen2.5:7b', response: normalResponseText(), done: true }]) });

    const result = await adapter.generate(baseInput);

    expect(result.fallback_used).toBe(false);
    const traces = listTraces(card.drug_id, db);
    expect(traces).toHaveLength(1);
    const trace = traces[0];
    expect(trace.drug_id).toBe(card.drug_id);
    expect(trace.model_version).toBe('qwen2.5:7b');
    expect(trace.fallback_used).toBe(false);
    expect(trace.source_id_count).toBe(5);
    expect(trace.prompt_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(trace.response_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(trace.latency_ms).toBeGreaterThanOrEqual(0);
    expect(trace.ts).toMatch(/T/);
  });

  it('fallback 路径: 重试用尽 → fallback_used=true, source_id_count=5 (来自模板)', async () => {
    const adapter = new LlmAdapter({ fetchImpl: mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]) });

    const result = await adapter.generate(baseInput);

    expect(result.fallback_used).toBe(true);
    const traces = listTraces(card.drug_id, db);
    expect(traces).toHaveLength(1);
    expect(traces[0].fallback_used).toBe(true);
    // 模板 5 段也都带 source_id
    expect(traces[0].source_id_count).toBe(5);
  });

  it('HTTP 5xx 路径: Ollama 不可用 → fallback_used=true, latency_ms 仍记录', async () => {
    const adapter = new LlmAdapter({ fetchImpl: mockFetchFromScript([{ __httpError: 503, detail: 'down' }]) });

    const result = await adapter.generate(baseInput);

    expect(result.fallback_used).toBe(true);
    const traces = listTraces(card.drug_id, db);
    expect(traces).toHaveLength(1);
    expect(traces[0].fallback_used).toBe(true);
  });

  it('throwOnNoSource=true 抛错路径: trace 已落库, 调用方仍收到 NoSourceIdError', async () => {
    const adapter = new LlmAdapter({ fetchImpl: mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]), throwOnNoSource: true });

    await expect(adapter.generate(baseInput)).rejects.toBeInstanceOf(NoSourceIdError);

    const traces = listTraces(card.drug_id, db);
    expect(traces).toHaveLength(1);
    // 失败 trace 默认 fallback_used=false —— 表达"未走 fallback，只是抛错"
    expect(traces[0].fallback_used).toBe(false);
  });

  it('同一药物两次 generate → 落库 2 条, 时间倒序', async () => {
    const adapter = new LlmAdapter({ fetchImpl: mockFetchFromScript([
      { model: 'qwen2.5:7b', response: normalResponseText(), done: true },
      { model: 'qwen2.5:7b', response: normalResponseText(), done: true },
    ]) });

    await adapter.generate(baseInput);
    await new Promise((r) => setTimeout(r, 2));
    await adapter.generate(baseInput);

    const traces = listTraces(card.drug_id, db);
    expect(traces).toHaveLength(2);
    // 时间倒序：第二行的 ts >= 第一行
    expect(new Date(traces[0].ts).getTime()).toBeGreaterThanOrEqual(new Date(traces[1].ts).getTime());
  });
});

// ---------------------------------------------------------------------------
// 2) insertTrace 参数校验
// ---------------------------------------------------------------------------

describe('insertTrace 参数校验', () => {
  const valid = {
    drug_id: 'lecanemab',
    model_version: 'qwen2.5:7b',
    prompt_hash: hashPrompt('hello'),
    response_hash: hashResponse('world'),
    source_id_count: 5,
    fallback_used: false,
    latency_ms: 10,
  };

  it('合法输入 → 落库 + 自增 id', () => {
    const record = insertTrace(valid, db);
    expect(record.id).toBeGreaterThan(0);
    expect(record.drug_id).toBe(valid.drug_id);
  });

  it('空 drug_id 抛错', () => {
    expect(() => insertTrace({ ...valid, drug_id: '   ' }, db)).toThrow(TypeError);
  });

  it('非 64 位 hex 的 prompt_hash 抛错', () => {
    expect(() => insertTrace({ ...valid, prompt_hash: 'short' }, db)).toThrow(TypeError);
  });

  it('负数 source_id_count 抛错', () => {
    expect(() => insertTrace({ ...valid, source_id_count: -1 }, db)).toThrow(TypeError);
  });

  it('非整数 latency_ms 抛错', () => {
    expect(() => insertTrace({ ...valid, latency_ms: 1.5 }, db)).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// 3) listTraces
// ---------------------------------------------------------------------------

describe('listTraces', () => {
  it('按 drug_id 过滤', () => {
    insertTrace({ ...baseTrace('a'), drug_id: 'lecanemab' }, db);
    insertTrace({ ...baseTrace('b'), drug_id: 'donanemab' }, db);

    const aOnly = listTraces('lecanemab', db);
    expect(aOnly).toHaveLength(1);
    expect(aOnly[0].drug_id).toBe('lecanemab');

    const all = listTraces(undefined, db);
    expect(all).toHaveLength(2);
  });

  it('空库返回空数组', () => {
    expect(listTraces(undefined, db)).toEqual([]);
  });
});

function baseTrace(suffix: string) {
  return {
    drug_id: 'lecanemab',
    model_version: 'qwen2.5:7b',
    prompt_hash: hashPrompt(`p-${suffix}`),
    response_hash: hashResponse(`r-${suffix}`),
    source_id_count: 5,
    fallback_used: false,
    latency_ms: 1,
  };
}
