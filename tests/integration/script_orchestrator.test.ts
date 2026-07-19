import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CardStore } from '../../src/backend/services/card_store.js';
import { closeDb, getDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { LlmAdapter } from '../../src/backend/services/llm_adapter.js';
import {
  ScriptGenerationError,
  ScriptOrchestrator,
  type ScriptBundle,
} from '../../src/backend/services/script_orchestrator.js';
import type {
  BoundaryBreach,
  FactCard,
  ScriptSentence,
} from '../../src/shared/types.js';

const INPUT = {
  drug_id: 'lecanemab',
  patient_profile: {
    mmse_score: 22,
    family_decision: 'shared',
    insurance_status: 'covered',
  },
  department: 'memory_clinic' as const,
  use_llm: false,
};

function readFixture(): FactCard {
  return JSON.parse(
    readFileSync(resolve(process.cwd(), 'fixtures/cards/lecanemab.json'), 'utf8'),
  ) as FactCard;
}

function expectPipelineError(
  error: unknown,
  code: ScriptGenerationError['code'],
  statusCode: number,
): void {
  expect(error).toBeInstanceOf(ScriptGenerationError);
  expect(error).toMatchObject({ code, statusCode });
}

function safeSentences(): ScriptSentence[] {
  const steps = ['opening', 'mechanism', 'coverage', 'monitoring', 'closing'] as const;
  return steps.map((stepId, index) => ({
    step_id: stepId,
    order: index + 1,
    dept_variant: 'memory_clinic',
    text: `第 ${index + 1} 段公开资料核对说明`,
    source_id: 'disclaimer',
    source_field: 'payload.disclaimer',
    model_version: 'test-model',
    fallback_used: false,
  }));
}

describe('ScriptOrchestrator complete pipeline', () => {
  let store: CardStore;

  beforeAll(() => {
    const db = resetDbForTest();
    store = new CardStore(db);
    store.insert({
      ...readFixture(),
      updated_at: new Date().toISOString(),
      ttl_days: 365,
    });
  });

  afterAll(() => {
    closeDb();
  });

  it('returns a complete ScriptBundle after card → ttl → template → draft → boundary', async () => {
    const orchestrator = new ScriptOrchestrator({
      db: getDb(),
      cardStore: store,
      llmAdapter: new LlmAdapter(),
    });

    const bundle: ScriptBundle = await orchestrator.generate(INPUT);

    expect(bundle).toMatchObject({
      drug_id: 'lecanemab',
      fact_card_version: 1,
      model_version: 'disabled',
      fallback_used: true,
      attempts: 0,
      doctor_edits: [],
      breach_count: 0,
    });
    expect(bundle.sentences).toHaveLength(5);
    expect(bundle.sentences.map((sentence) => sentence.step_id)).toEqual([
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ]);
    expect(bundle.sentences.every((sentence) => sentence.source_id.length > 0)).toBe(true);
  });

  it('stops at card loading and reports card_not_found', async () => {
    const orchestrator = new ScriptOrchestrator({ db: getDb(), cardStore: store });

    await orchestrator
      .generate({ ...INPUT, drug_id: 'unknown-drug' })
      .then(() => expect.fail('expected card_not_found'))
      .catch((error: unknown) => expectPipelineError(error, 'card_not_found', 404));
  });

  it('stops at TTL validation and reports card_expired', async () => {
    const active = store.getById('lecanemab');
    expect(active).not.toBeNull();
    const orchestrator = new ScriptOrchestrator({
      db: getDb(),
      cardStore: {
        getById: () => ({ ...active!, isExpired: true }),
      },
    });

    await orchestrator
      .generate(INPUT)
      .then(() => expect.fail('expected card_expired'))
      .catch((error: unknown) => expectPipelineError(error, 'card_expired', 409));
  });

  it('does not call the draft stage when template rendering fails', async () => {
    const generateDraft = vi.fn(async () => ({
      sentences: safeSentences(),
      fallback_used: false,
      attempts: 1,
      model_version: 'test-model',
    }));
    const orchestrator = new ScriptOrchestrator({
      db: getDb(),
      cardStore: store,
      templateEngine: {
        renderDepartment: () => {
          throw new Error('required source field missing');
        },
      },
      llmAdapter: { generate: generateDraft },
    });

    await orchestrator
      .generate(INPUT)
      .then(() => expect.fail('expected template failure'))
      .catch((error: unknown) => expectPipelineError(error, 'generation_failed', 500));
    expect(generateDraft).not.toHaveBeenCalled();
  });

  it('propagates draft generation failures as generation_failed', async () => {
    const orchestrator = new ScriptOrchestrator({
      db: getDb(),
      cardStore: store,
      templateEngine: { renderDepartment: () => new Array(5).fill({}) },
      llmAdapter: {
        generate: async () => {
          throw new Error('local model unavailable');
        },
      },
    });

    await orchestrator
      .generate(INPUT)
      .then(() => expect.fail('expected draft failure'))
      .catch((error: unknown) => expectPipelineError(error, 'generation_failed', 500));
  });

  it('propagates boundary failures with the complete breach payload', async () => {
    const breach: BoundaryBreach = {
      type: 'no_treatment_advice',
      rule_intent: '不输出诊疗建议',
      sentence_id: 'mechanism#2',
      step_id: 'mechanism',
      order: 2,
      matched: '建议尝试',
      pattern_index: 0,
    };
    const orchestrator = new ScriptOrchestrator({
      db: getDb(),
      cardStore: store,
      templateEngine: { renderDepartment: () => new Array(5).fill({}) },
      llmAdapter: {
        generate: async () => ({
          sentences: safeSentences(),
          fallback_used: false,
          attempts: 1,
          model_version: 'test-model',
        }),
      },
      boundaryCheck: () => ({ clean: false, breaches: [breach] }),
    });

    await orchestrator
      .generate(INPUT)
      .then(() => expect.fail('expected boundary failure'))
      .catch((error: unknown) => {
        expectPipelineError(error, 'boundary_breach', 422);
        expect((error as ScriptGenerationError).breaches).toEqual([breach]);
      });
  });
});
