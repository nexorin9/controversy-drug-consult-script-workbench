import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../../src/backend/server.js';
import { CardStore } from '../../src/backend/services/card_store.js';
import { closeDb, getDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import {
  LlmAdapter,
  SECTION_DELIMITERS,
} from '../../src/backend/services/llm_adapter.js';
import { ScriptOrchestrator } from '../../src/backend/services/script_orchestrator.js';
import type { FactCard, OllamaGenerateResponse } from '../../src/shared/types.js';

const body = (overrides: Record<string, unknown> = {}) => ({
  drug_id: 'lecanemab',
  patient_profile: {
    mmse_score: 22,
    family_decision: 'shared',
    insurance_status: 'covered',
  },
  department: 'memory_clinic',
  use_llm: true,
  ...overrides,
});

function fiveSectionResponse(unsafe = false): string {
  return [
    `${SECTION_DELIMITERS.OPENING}本次核对公开事实卡资料 [source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}${unsafe ? '建议尝试该药。' : '监测安排以公开标签为准。'} [source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}报销状态以事实卡与当地经办规则为准 [source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}监测与替代药信息列入面诊问题清单 [source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}本稿不构成诊断、治疗或报销承诺 [source=disclaimer]`,
  ].join('\n');
}

function missingSourceResponse(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}本次核对公开事实卡资料`,
    `${SECTION_DELIMITERS.MECHANISM}监测安排以公开标签为准`,
    `${SECTION_DELIMITERS.COVERAGE}报销状态以当地经办规则为准`,
    `${SECTION_DELIMITERS.MONITORING}请在面诊时逐项核对`,
    `${SECTION_DELIMITERS.CLOSING}本稿仅作资料整理`,
  ].join('\n');
}

describe('POST /api/v1/scripts/generate', () => {
  let app: FastifyInstance;
  let ollamaCalls = 0;

  beforeAll(async () => {
    const db = resetDbForTest();
    const fixture = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
    ) as FactCard;
    const store = new CardStore(db);
    store.insert({ ...fixture, updated_at: new Date().toISOString(), ttl_days: 365 });
    store.insert({
      ...fixture,
      drug_id: 'expired-card',
      updated_at: '2020-01-01T00:00:00.000Z',
      ttl_days: 1,
    });

    const fetchImpl: typeof fetch = async (_input, init) => {
      ollamaCalls += 1;
      const request = JSON.parse(String(init?.body)) as { prompt: string; model: string };
      const profileRequestsFallback = request.prompt.includes('家庭决策 = missing-source');
      const profileRequestsBreach = request.prompt.includes('家庭决策 = boundary');
      const response: OllamaGenerateResponse = {
        model: request.model,
        response: profileRequestsFallback
          ? missingSourceResponse()
          : fiveSectionResponse(profileRequestsBreach),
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

  it('returns five evidence-linked sections from the LLM path', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body(),
    });

    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.sentences).toHaveLength(5);
    expect(result.fallback_used).toBe(false);
    expect(result.model_version).toBe('qwen2.5:7b');
    expect(result.sentences.every((sentence: { source_id: string }) => sentence.source_id.length > 0)).toBe(true);
  });

  it('uses the pure template path without contacting Ollama when use_llm=false', async () => {
    const callsBefore = ollamaCalls;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body({ use_llm: false }),
    });

    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.sentences).toHaveLength(5);
    expect(result.fallback_used).toBe(true);
    expect(result.model_version).toBe('disabled');
    expect(ollamaCalls).toBe(callsBefore);
  });

  it('falls back to five template sections after two source-less LLM responses', async () => {
    const callsBefore = ollamaCalls;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body({
        patient_profile: {
          mmse_score: 22,
          family_decision: 'missing-source',
          insurance_status: 'covered',
        },
      }),
    });

    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.fallback_used).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.sentences).toHaveLength(5);
    expect(ollamaCalls - callsBefore).toBe(2);
  });

  it('returns 422 and audits the event when boundary guard blocks a sentence', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body({
        patient_profile: {
          mmse_score: 22,
          family_decision: 'boundary',
          insurance_status: 'covered',
        },
      }),
    });

    expect(response.statusCode).toBe(422);
    const result = response.json();
    expect(result.error).toBe('boundary_breach');
    expect(result.breaches.some((breach: { type: string }) => breach.type === 'no_treatment_advice')).toBe(true);

    const auditCount = resetAuditRead().length;
    expect(auditCount).toBeGreaterThan(0);
  });

  it('returns 409 before generation when the fact card TTL has expired', async () => {
    const callsBefore = ollamaCalls;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body({ drug_id: 'expired-card' }),
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('card_expired');
    expect(ollamaCalls).toBe(callsBefore);
    const audit = getDb()
      .prepare("SELECT detail FROM audit_events WHERE event_type = 'generation_failed' AND drug_id = ?")
      .get('expired-card') as { detail: string } | undefined;
    expect(audit).toBeDefined();
    expect(JSON.parse(audit!.detail).code).toBe('card_expired');
  });

  it('rejects malformed patient profiles before the pipeline runs', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/scripts/generate',
      payload: body({ patient_profile: { mmse_score: 31 } }),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('invalid_request');
  });
});

function resetAuditRead(): unknown[] {
  return getDb()
    .prepare("SELECT * FROM audit_events WHERE event_type = 'boundary_breach'")
    .all();
}
