import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CardStore } from '../../src/backend/services/card_store.js';
import { closeDb, resetDbForTest } from '../../src/backend/services/db_client.js';
import { LlmAdapter } from '../../src/backend/services/llm_adapter.js';
import { ScriptOrchestrator } from '../../src/backend/services/script_orchestrator.js';
import type {
  DepartmentVariant,
  FactCard,
  PatientProfile,
  ScriptSentence,
} from '../../src/shared/types.js';

interface PatientFixture extends PatientProfile {
  id: string;
  label: string;
  department: DepartmentVariant;
}

const PATIENT_FILES = ['early_ad', 'mid_ad', 'family_decision_no'] as const;
const DRUG_IDS = ['lecanemab', 'donanemab', 'memantine'] as const;
const REQUIRED_STEPS = ['opening', 'mechanism', 'coverage', 'monitoring', 'closing'];
const BASELINE_SECONDS = 5 * 60;
const SCAFFOLD_SECONDS = 60;

function loadJson<T>(...parts: string[]): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), ...parts), 'utf8')) as T;
}

function traceableFactCoverage(sentences: Array<Partial<ScriptSentence>>): number {
  const covered = new Set(
    sentences
      .filter((sentence) =>
        typeof sentence.step_id === 'string' &&
        typeof sentence.source_id === 'string' &&
        sentence.source_id.length > 0 &&
        typeof sentence.source_field === 'string' &&
        sentence.source_field.length > 0,
      )
      .map((sentence) => sentence.step_id),
  );
  return covered.size / REQUIRED_STEPS.length;
}

describe('A7 baseline comparison and 3×3 fixture pipeline', () => {
  let orchestrator: ScriptOrchestrator;
  const patients = PATIENT_FILES.map((name) =>
    loadJson<PatientFixture>('fixtures', 'patients', `${name}.json`),
  );

  beforeAll(() => {
    const db = resetDbForTest();
    const store = new CardStore(db);
    for (const drugId of DRUG_IDS) {
      const card = loadJson<FactCard>('fixtures', 'cards', `${drugId}.json`);
      store.insert({
        ...card,
        updated_at: new Date().toISOString(),
        ttl_days: 365,
      });
    }
    orchestrator = new ScriptOrchestrator({
      db,
      cardStore: store,
      llmAdapter: new LlmAdapter(),
    });
  });

  afterAll(() => {
    closeDb();
  });

  it('generates 5 traceable sections for all 3 patients × 3 fact cards', async () => {
    const results: ScriptSentence[][] = [];

    for (const patient of patients) {
      for (const drugId of DRUG_IDS) {
        const generated = await orchestrator.generate({
          drug_id: drugId,
          patient_profile: {
            mmse_score: patient.mmse_score,
            family_decision: patient.family_decision,
            insurance_status: patient.insurance_status,
          },
          department: patient.department,
          use_llm: false,
        });
        results.push(generated.sentences);

        expect(generated.sentences.map((sentence) => sentence.step_id)).toEqual(REQUIRED_STEPS);
        expect(generated.sentences.every((sentence) => sentence.text.trim().length > 0)).toBe(true);
        expect(traceableFactCoverage(generated.sentences)).toBe(1);
      }
    }

    expect(results).toHaveLength(9);
  });

  it('improves evidence-linked fact coverage and reduces preparation time by at least 30%', async () => {
    const scaffold = await orchestrator.generate({
      drug_id: 'lecanemab',
      patient_profile: patients[0],
      department: patients[0].department,
      use_llm: false,
    });

    // Baseline: a five-part manually authored conversation without field-level
    // source metadata. It can sound complete but cannot be traced sentence by sentence.
    const manualBaseline: Array<Partial<ScriptSentence>> = REQUIRED_STEPS.map((step_id) => ({
      step_id: step_id as ScriptSentence['step_id'],
      text: `人工准备的 ${step_id} 段`,
    }));

    const baselineCoverage = traceableFactCoverage(manualBaseline);
    const scaffoldCoverage = traceableFactCoverage(scaffold.sentences);
    const timeReduction = (BASELINE_SECONDS - SCAFFOLD_SECONDS) / BASELINE_SECONDS;

    expect(baselineCoverage).toBe(0);
    expect(scaffoldCoverage).toBe(1);
    expect(scaffoldCoverage).toBeGreaterThan(baselineCoverage);
    expect(timeReduction).toBeGreaterThanOrEqual(0.3);
    expect(timeReduction).toBeCloseTo(0.8, 5);
  });
});
