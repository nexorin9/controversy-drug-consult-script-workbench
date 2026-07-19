import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPrompt,
  DEFAULT_MODEL,
  hashPrompt,
  hashResponse,
  LlmAdapter,
  MAX_ATTEMPTS,
  NoSourceIdError,
  OllamaUnavailableError,
  OllamaClient,
  parseLlmResponse,
  SECTION_DELIMITERS,
  stripTrailingSourceTag,
  TimeoutError,
} from '@backend/services/llm_adapter';
import type {
  FactCard,
  OllamaGenerateResponse,
  PatientProfile,
} from '@shared/types';

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;

const profile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

// ---------------------------------------------------------------------------
// helpers — mock fetch with a list of pre-canned Ollama responses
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
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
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

const baseInput = { factCard: card, patientProfile: profile, department: 'neurology' as const };

function normalResponseText(): string {
  // 5 段，每段带 source；闭合段附 [model=…]
  return [
    `${SECTION_DELIMITERS.OPENING}本次先核对 {{drug_name}} 的公开资料，提醒：{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按公开标签安排 MRI 监测 {{mri_freq}}，并对照 MMSE 22 仅作范围参考 [source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}医保状态 {{cms_status}}，月费用估算 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}请把监测安排 {{mri_freq}} 与替代药物 {{alternative_drug}} 列入问题清单 [source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}今天只整理 {{drug_name}} 的公开事实。{{disclaimer}} [source=disclaimer] [model=qwen2.5:7b]`,
  ].join('\n');
}

function missingSourceResponseText(): string {
  // 第 1 次：第 2 段和第 4 段缺 [source=N]
  return [
    `${SECTION_DELIMITERS.OPENING}核对 {{drug_name}} 的资料。{{disclaimer}} [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按 MRI 监测安排，对照 MMSE 22。`,
    `${SECTION_DELIMITERS.COVERAGE}医保状态 {{cms_status}}，月费用估算 {{monthly_cost}} 美元 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测安排 {{mri_freq}} 与替代药物 {{alternative_drug}}。`,
    `${SECTION_DELIMITERS.CLOSING}今天整理 {{drug_name}} 的事实与待确认问题。{{disclaimer}} [source=disclaimer]`,
  ].join('\n');
}

function retrySuccessResponseText(): string {
  // 第 2 次：5 段全带 source
  return normalResponseText();
}

// ---------------------------------------------------------------------------
// 1) buildPrompt 独立测试
// ---------------------------------------------------------------------------

describe('buildPrompt', () => {
  it('embeds the five hard section delimiters in canonical order', () => {
    const prompt = buildPrompt(baseInput);
    const positions = ['OPENING', 'MECHANISM', 'COVERAGE', 'MONITORING', 'CLOSING'].map((key) => {
      const token = SECTION_DELIMITERS[key as keyof typeof SECTION_DELIMITERS];
      return { key, idx: prompt.indexOf(token) };
    });
    for (const { idx } of positions) {
      expect(idx).toBeGreaterThanOrEqual(0);
    }
    // 顺序：OPENING 在最前，CLOSING 在最后
    const sortedByIdx = [...positions].sort((a, b) => a.idx - b.idx).map(({ key }) => key);
    expect(sortedByIdx).toEqual(['OPENING', 'MECHANISM', 'COVERAGE', 'MONITORING', 'CLOSING']);
  });

  it('injects all fact-card fields and patient context', () => {
    const prompt = buildPrompt(baseInput);
    expect(prompt).toContain(card.payload.drug_name);
    expect(prompt).toContain(card.payload.indication);
    expect(prompt).toContain(String(card.payload.monthly_cost_usd_estimate));
    expect(prompt).toContain(String(card.cms_status));
    expect(prompt).toContain(String(profile.mmse_score));
    expect(prompt).toContain(baseInput.department);
  });

  it('includes the hard prohibition instructions at the end', () => {
    const prompt = buildPrompt(baseInput);
    expect(prompt).toContain('末尾必须带');
    expect(prompt).toContain('[source=N]');
    expect(prompt).toContain('禁止');
    expect(prompt).toContain('诊疗建议');
    expect(prompt).toContain('剂量');
    expect(prompt).toContain('替医生判定');
  });
});

// ---------------------------------------------------------------------------
// 2) parseLlmResponse 独立测试
// ---------------------------------------------------------------------------

describe('parseLlmResponse', () => {
  it('extracts five sections with their [source=N] tags and an optional [model=…]', () => {
    const parsed = parseLlmResponse(normalResponseText());
    expect(parsed.parseFailures).toEqual([]);
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.sections.map((s) => s.step_id)).toEqual([
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ]);
    expect(parsed.sections.map((s) => s.source_id)).toEqual([
      'drug_name',
      'mri_freq',
      'cms_status',
      'mri_freq',
      'disclaimer',
    ]);
    expect(parsed.modelVersion).toBe('qwen2.5:7b');
  });

  it('reports missing sources in parseFailures', () => {
    const parsed = parseLlmResponse(missingSourceResponseText());
    expect(parsed.parseFailures).toEqual(['mechanism', 'monitoring']);
    expect(parsed.sections[1].source_id).toBeNull();
    expect(parsed.sections[3].source_id).toBeNull();
  });

  it('falls back to fallbackModel when [model=…] is absent', () => {
    const parsed = parseLlmResponse(missingSourceResponseText(), 'custom-model:1');
    expect(parsed.modelVersion).toBe('custom-model:1');
  });

  it('fills empty segments when LLM emits fewer than 5 delimiters', () => {
    const partial = `${SECTION_DELIMITERS.OPENING}only opening [source=drug_name]`;
    const parsed = parseLlmResponse(partial);
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.parseFailures).toEqual(['mechanism', 'coverage', 'monitoring', 'closing']);
  });
});

// ---------------------------------------------------------------------------
// 3) stripTrailingSourceTag
// ---------------------------------------------------------------------------

describe('stripTrailingSourceTag', () => {
  it('removes a trailing [source=…] tag from text', () => {
    const { cleaned, sourceId } = stripTrailingSourceTag('hello world [source=drug_name]');
    expect(cleaned).toBe('hello world');
    expect(sourceId).toBe('drug_name');
  });

  it('keeps text unchanged when no source tag is present', () => {
    const { cleaned, sourceId } = stripTrailingSourceTag('hello world');
    expect(cleaned).toBe('hello world');
    expect(sourceId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4) OllamaClient 直接测试 — 单元级
// ---------------------------------------------------------------------------

describe('OllamaClient', () => {
  it('POSTs to /api/generate with model/prompt/stream and returns parsed JSON', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: 'ok', done: true },
    ]);
    const client = new OllamaClient({ fetchImpl });
    const result = await client.generate('hello');
    expect(result.model).toBe('qwen2.5:7b');
    expect(result.response).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:11434/api/generate');
    expect(calls[0].body).toEqual({ model: 'qwen2.5:7b', prompt: 'hello', stream: false });
  });

  it('retries once on HTTP 5xx and returns the second response when first fails', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { __httpError: 503, detail: 'service unavailable' },
      { model: 'qwen2.5:7b', response: 'recovered', done: true },
    ]);
    const client = new OllamaClient({ fetchImpl });
    const result = await client.generate('hello');
    expect(calls).toHaveLength(2);
    expect(result.model).toBe('qwen2.5:7b');
    expect(result.response).toBe('recovered');
  });

  it('retries once on HTTP 4xx and succeeds on second attempt', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { __httpError: 404, detail: 'model not found' },
      { model: 'qwen2.5:7b', response: 'ok', done: true },
    ]);
    const client = new OllamaClient({ fetchImpl });
    const result = await client.generate('hello');
    expect(calls).toHaveLength(2);
    expect(result.response).toBe('ok');
  });

  it('throws OllamaUnavailableError after both HTTP attempts return 5xx', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([{ __httpError: 500, detail: 'oops' }]);
    const client = new OllamaClient({ fetchImpl });
    await expect(client.generate('hello')).rejects.toBeInstanceOf(OllamaUnavailableError);
    expect(calls).toHaveLength(2);
  });

  it('retries once after fetch rejects (ECONNREFUSED) and succeeds on second attempt', async () => {
    let attemptCount = 0;
    const fetchImpl: typeof fetch = async () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        throw new Error('ECONNREFUSED');
      }
      return new Response(JSON.stringify({ model: 'qwen2.5:7b', response: 'recovered', done: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const client = new OllamaClient({ fetchImpl });
    const result = await client.generate('hello');
    expect(attemptCount).toBe(2);
    expect(result.response).toBe('recovered');
  });

  it('throws OllamaUnavailableError when fetch rejects on both attempts', async () => {
    let attemptCount = 0;
    const fetchImpl: typeof fetch = async () => {
      attemptCount += 1;
      throw new Error('ECONNREFUSED');
    };
    const client = new OllamaClient({ fetchImpl });
    await expect(client.generate('hello')).rejects.toBeInstanceOf(OllamaUnavailableError);
    expect(attemptCount).toBe(2);
  });

  it('retries once on timeout (DOMException TimeoutError) and succeeds on second attempt', async () => {
    let attemptCount = 0;
    const fetchImpl: typeof fetch = async () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        throw new DOMException('aborted', 'TimeoutError');
      }
      return new Response(JSON.stringify({ model: 'qwen2.5:7b', response: 'after-timeout', done: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const client = new OllamaClient({ fetchImpl, timeoutMs: 100 });
    const result = await client.generate('hello');
    expect(attemptCount).toBe(2);
    expect(result.response).toBe('after-timeout');
  });

  it('throws TimeoutError when fetch times out on both attempts', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new DOMException('aborted', 'TimeoutError');
    };
    const client = new OllamaClient({ fetchImpl, timeoutMs: 100 });
    await expect(client.generate('hello')).rejects.toBeInstanceOf(TimeoutError);
  });

  it('throws OllamaUnavailableError when response is missing required fields (no retry on schema issues)', async () => {
    let attemptCount = 0;
    const fetchImpl: typeof fetch = async () => {
      attemptCount += 1;
      return new Response(JSON.stringify({ model: 'x' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const client = new OllamaClient({ fetchImpl });
    await expect(client.generate('hello')).rejects.toBeInstanceOf(OllamaUnavailableError);
    expect(attemptCount).toBe(1); // 不重试 — server returned 200 但 schema 坏
  });

  it('exports DEFAULT_MODEL and the OllamaClient.endpoint is stable', () => {
    const c = new OllamaClient({ ollamaUrl: 'http://example.com:11434/', fetchImpl: (() => Promise.resolve(new Response())) as unknown as typeof fetch });
    expect(c.endpoint).toBe('http://example.com:11434/api/generate');
    expect(DEFAULT_MODEL).toBe('qwen2.5:7b');
  });
});

// ---------------------------------------------------------------------------
// 5) LlmAdapter.generate — 4 个端到端路径
// ---------------------------------------------------------------------------

describe('LlmAdapter.generate', () => {
  it('returns 5 sentences with sources on the normal path (no fallback, single attempt)', async () => {
    const { fetchImpl } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: normalResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    expect(result.fallback_used).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.model_version).toBe('qwen2.5:7b');
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.source_id).not.toBe('');
      expect(String(sentence.text)).not.toContain('[source=');
      expect(sentence.fallback_used).toBe(false);
      expect(sentence.model_version).toBe('qwen2.5:7b');
    }
  });

  it('retries when first response is missing sources, and succeeds on second attempt', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: retrySuccessResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    expect(calls).toHaveLength(2);
    expect(result.fallback_used).toBe(false);
    expect(result.attempts).toBe(2);
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.source_id).not.toBe('');
    }
  });

  it('falls back to template engine when both attempts miss sources (default mode)', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    expect(calls).toHaveLength(MAX_ATTEMPTS);
    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(MAX_ATTEMPTS);
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.fallback_used).toBe(true);
      expect(sentence.source_id).not.toBe('');
    }
    // fallback 走 template_engine，应包含 drug_name 与 disclaimer 字样
    expect(result.sentences[0].text).toContain(card.payload.drug_name);
  });

  it('throws NoSourceIdError when both attempts miss sources and throwOnNoSource=true', async () => {
    const { fetchImpl } = mockFetchFromScript([
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
      { model: 'qwen2.5:7b', response: missingSourceResponseText(), done: true },
    ]);
    const adapter = new LlmAdapter({ fetchImpl, throwOnNoSource: true });

    await expect(adapter.generate(baseInput)).rejects.toBeInstanceOf(NoSourceIdError);
    try {
      await adapter.generate(baseInput);
    } catch (err) {
      expect((err as NoSourceIdError).sectionIds).toEqual(['mechanism', 'monitoring']);
      expect((err as NoSourceIdError).attempts).toBe(MAX_ATTEMPTS);
    }
  });

  it('falls back to template engine when Ollama returns HTTP 5xx', async () => {
    const { fetchImpl } = mockFetchFromScript([{ __httpError: 503, detail: 'service unavailable' }]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate(baseInput);

    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.sentences).toHaveLength(5);
    for (const sentence of result.sentences) {
      expect(sentence.fallback_used).toBe(true);
    }
    expect(result.sentences[0].text).toContain(card.payload.drug_name);
  });

  it('skips HTTP entirely when use_llm=false and returns fallback', async () => {
    const { fetchImpl, calls } = mockFetchFromScript([]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate({ ...baseInput, use_llm: false });

    expect(calls).toHaveLength(0);
    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(0);
    expect(result.model_version).toBe('disabled');
    expect(result.sentences).toHaveLength(5);
    expect(result.sentences[0].text).toContain(card.payload.drug_name);
  });

  it('hashPrompt and hashResponse produce stable SHA-256 hex digests', () => {
    expect(hashPrompt('hello')).toMatch(/^[a-f0-9]{64}$/);
    expect(hashResponse('world')).toMatch(/^[a-f0-9]{64}$/);
    expect(hashPrompt('hello')).toBe(hashPrompt('hello'));
    expect(hashResponse('world')).toBe(hashResponse('world'));
    expect(hashPrompt('hello')).not.toBe(hashResponse('world'));
  });
});

// ---------------------------------------------------------------------------
// 6) memory_clinic 变体覆盖
// ---------------------------------------------------------------------------

describe('LlmAdapter memory_clinic variant', () => {
  it('uses the department variant in prompt and rendered fallback', async () => {
    const { fetchImpl } = mockFetchFromScript([
      { __httpError: 500, detail: 'down' }, // force fallback
    ]);
    const adapter = new LlmAdapter({ fetchImpl });

    const result = await adapter.generate({ ...baseInput, department: 'memory_clinic' });

    expect(result.fallback_used).toBe(true);
    for (const sentence of result.sentences) {
      expect(sentence.dept_variant).toBe('memory_clinic');
    }
  });
});