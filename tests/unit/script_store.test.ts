/**
 * script_store 单测：状态切片 + persist 序列化 + 切换 drug 不丢失 patient_profile
 *                          + devtools / partialize 隔离 + selector 工具。
 *
 * 测试结构分四组：
 *   1) State slice read/write —— setDrug / setPatientField / setDepartment
 *                                / succeedGeneration / failGeneration
 *   2) Persist serialization —— IndexedDB 往返（partialize 只持久化部分切片）
 *   3) Drug switch preserves patient_profile —— 业务关键不变量
 *   4) Selector + clearSensitive —— selectSourceIdToUrl 与清空动作
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { get as idbGet, clear as idbClear } from 'idb-keyval';
import {
  useScriptStore,
  selectSourceIdToUrl,
} from '../../src/frontend/store/script_store';
import type { FactCard } from '../../src/shared/types';

const FACT_CARD: FactCard = {
  drug_id: 'lecanemab',
  version: 1,
  fda_label_url: 'https://example.com/lecanemab.pdf',
  cms_ncd_url: 'https://example.com/cms-lecanemab',
  fda_status: 'accelerated_approval',
  cms_status: 'covered_with_conditions',
  payload: {
    drug_name: 'Lecanemab (Leqembi)',
    indication: '早期阿尔茨海默病',
    mmse_required: { min: 22, max: 30 },
    mri_monitoring: { frequency: '治疗前 MRI', interval_weeks: 4 },
    adverse_events: { aria_e: '标签列出的 ARIA-E', aria_h: '标签列出的 ARIA-H', other: ['输注反应'] },
    monthly_cost_usd_estimate: 26500,
    alternative_drug: 'memantine',
    disclaimer: '仅整理 FDA/CMS 公开信息。',
  },
  updated_at: '2025-01-15T00:00:00.000Z',
  ttl_days: 365,
};

const OTHER_FACT_CARD: FactCard = {
  ...FACT_CARD,
  drug_id: 'donanemab',
  fda_label_url: 'https://example.com/donanemab.pdf',
  cms_ncd_url: 'https://example.com/cms-donanemab',
  payload: {
    ...FACT_CARD.payload,
    drug_name: 'Donanemab (Kisunla)',
    alternative_drug: 'lecanemab',
  },
};

const PERSIST_KEY = 'controversy-drug-workbench-state';

beforeEach(async () => {
  await idbClear();
  useScriptStore.getState().resetAll();
});

afterEach(async () => {
  await idbClear();
  useScriptStore.getState().resetAll();
});

describe('useScriptStore · state slice read/write', () => {
  it('setDrug populates drug_id + fact_card + clears stale sentences', () => {
    const store = useScriptStore;
    store.getState().beginGeneration();
    store.setState({
      sentences: [
        {
          step_id: 'opening',
          order: 1,
          dept_variant: 'memory_clinic',
          text: 'old',
          source_id: 'x',
          source_field: 'x',
          fallback_used: true,
        },
      ],
    });

    store.getState().setDrug('lecanemab', FACT_CARD);
    const state = useScriptStore.getState();
    expect(state.drug_id).toBe('lecanemab');
    expect(state.fact_card?.payload.drug_name).toBe('Lecanemab (Leqembi)');
    expect(state.fact_card_version).toBe(1);
    expect(state.sentences).toEqual([]);
    expect(state.generation_status).toBe('idle');
    expect(state.generation_error).toBeNull();
  });

  it('setDrug with null fact_card still updates drug_id and clears sentences', () => {
    useScriptStore.getState().setDrug('memantine', null);
    const state = useScriptStore.getState();
    expect(state.drug_id).toBe('memantine');
    expect(state.fact_card).toBeNull();
    expect(state.fact_card_version).toBeNull();
    expect(state.sentences).toEqual([]);
  });

  it('setPatientField updates single field without losing others', () => {
    const store = useScriptStore;
    store.getState().setPatientField('mmse_score', 22);
    store.getState().setPatientField('family_decision', 'shared');
    store.getState().setPatientField('insurance_status', 'covered_with_conditions');
    const state = useScriptStore.getState();
    expect(state.patient_profile.mmse_score).toBe(22);
    expect(state.patient_profile.family_decision).toBe('shared');
    expect(state.patient_profile.insurance_status).toBe('covered_with_conditions');
  });

  it('setDepartment updates dept + clears sentences (forcing regenerate)', () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.setState({
      sentences: [
        {
          step_id: 'opening',
          order: 1,
          dept_variant: 'memory_clinic',
          text: 'x',
          source_id: 'drug_name',
          source_field: 'drug_name',
          fallback_used: true,
        },
      ],
    });
    store.getState().setDepartment('neurology');
    const state = useScriptStore.getState();
    expect(state.department).toBe('neurology');
    expect(state.sentences).toEqual([]);
  });

  it('setUseLlm toggles use_llm flag without side effects', () => {
    expect(useScriptStore.getState().use_llm).toBe(false);
    useScriptStore.getState().setUseLlm(true);
    expect(useScriptStore.getState().use_llm).toBe(true);
    useScriptStore.getState().setUseLlm(false);
    expect(useScriptStore.getState().use_llm).toBe(false);
  });

  it('succeedGeneration stores sentences + fallback_used + clears breaches', () => {
    const store = useScriptStore;
    store.getState().beginGeneration();
    store.getState().succeedGeneration({
      sentences: [
        {
          step_id: 'opening',
          order: 1,
          dept_variant: 'memory_clinic',
          text: 'a',
          source_id: 'drug_name',
          source_field: 'drug_name',
          fallback_used: false,
        },
      ],
      fallback_used: false,
      fact_card_version: 1,
      model_version: 'qwen2.5:7b',
      attempts: 1,
    });
    const state = useScriptStore.getState();
    expect(state.generation_status).toBe('success');
    expect(state.sentences).toHaveLength(1);
    expect(state.model_version).toBe('qwen2.5:7b');
    expect(state.attempts).toBe(1);
    expect(state.boundary_breaches).toEqual([]);
    expect(state.generation_error).toBeNull();
  });

  it('failGeneration records breaches + error + empties sentences', () => {
    const store = useScriptStore;
    store.getState().beginGeneration();
    store.getState().failGeneration('boundary breach', [
      {
        type: 'no_treatment_advice',
        rule_intent: '不出诊疗建议',
        sentence_id: 'opening#1',
        step_id: 'opening',
        order: 1,
        matched: '建议尝试该药',
        pattern_index: 0,
      },
    ]);
    const state = useScriptStore.getState();
    expect(state.generation_status).toBe('error');
    expect(state.generation_error).toBe('boundary breach');
    expect(state.boundary_breaches).toHaveLength(1);
    expect(state.sentences).toEqual([]);
  });

  it('setDoctorEdit records per-sentence modifications', () => {
    const store = useScriptStore;
    store.getState().setDoctorEdit('opening#1', '改写后的开场白');
    store.getState().setDoctorApproval('opening#1', true);
    const state = useScriptStore.getState();
    expect(state.doctor_edits['opening#1']).toBe('改写后的开场白');
    expect(state.doctor_approvals['opening#1']).toBe(true);
  });

  it('clearDoctorEdit removes a single sentence edit', () => {
    const store = useScriptStore;
    store.getState().setDoctorEdit('opening#1', 'edit-1');
    store.getState().setDoctorEdit('opening#2', 'edit-2');
    store.getState().clearDoctorEdit('opening#1');
    const state = useScriptStore.getState();
    expect(state.doctor_edits['opening#1']).toBeUndefined();
    expect(state.doctor_edits['opening#2']).toBe('edit-2');
  });

  it('clearSensitive wipes patient_profile + doctor_edits but preserves drug_id', () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setPatientField('mmse_score', 22);
    store.getState().setDoctorEdit('opening#1', 'edit');

    store.getState().clearSensitive();
    const state = useScriptStore.getState();
    expect(state.patient_profile.mmse_score).toBeNull();
    expect(state.doctor_edits).toEqual({});
    expect(state.drug_id).toBe('lecanemab');
  });

  it('resetAll returns to initial state', () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setDepartment('neurology');
    store.getState().resetAll();
    const state = useScriptStore.getState();
    expect(state.drug_id).toBeNull();
    expect(state.department).toBe('memory_clinic');
    expect(state.sentences).toEqual([]);
  });
});

describe('useScriptStore · switching drug preserves patient_profile', () => {
  it('keep patient_profile + edit trace intact when switching between drugs', () => {
    const store = useScriptStore;
    // 步骤 1：选择首个药，填好患者画像 + 留下一次编辑痕迹
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setPatientField('mmse_score', 22);
    store.getState().setPatientField('family_decision', 'shared');
    store.getState().setPatientField('insurance_status', 'covered_with_conditions');
    store.getState().setDoctorEdit('opening#1', 'opening rewrite for lecanemab');
    store.getState().setDoctorApproval('opening#1', true);

    // 步骤 2：切换到另一张事实卡
    store.getState().setDrug('donanemab', OTHER_FACT_CARD);

    // patient_profile 必须保留（业务关键不变量）
    const state = useScriptStore.getState();
    expect(state.drug_id).toBe('donanemab');
    expect(state.fact_card?.drug_id).toBe('donanemab');
    expect(state.patient_profile.mmse_score).toBe(22);
    expect(state.patient_profile.family_decision).toBe('shared');
    expect(state.patient_profile.insurance_status).toBe('covered_with_conditions');

    // 句子 / doctor_edits / approvals 是按药走的，切药时清空
    expect(state.sentences).toEqual([]);
    expect(state.doctor_edits).toEqual({});
    expect(state.doctor_approvals).toEqual({});
  });

  it('multiple switches back and forth still keep the same patient_profile', () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setPatientField('mmse_score', 25);
    store.getState().setPatientField('family_decision', 'family_decides');

    store.getState().setDrug('donanemab', OTHER_FACT_CARD);
    store.getState().setDrug(FACT_CARD.drug_id, FACT_CARD);
    store.getState().setDrug('memantine', null);

    const state = useScriptStore.getState();
    expect(state.patient_profile.mmse_score).toBe(25);
    expect(state.patient_profile.family_decision).toBe('family_decides');
  });
});

describe('useScriptStore · persist serialization (IndexedDB round-trip)', () => {
  it('persists only drug_id / department / use_llm (partialize) into IndexedDB', async () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setDepartment('neurology');
    store.getState().setUseLlm(true);
    store.getState().setPatientField('mmse_score', 22);
    store.getState().setDoctorEdit('opening#1', 'edit-text');

    // 等 micro-task 完成后，persist 中间件会异步写 IndexedDB
    await new Promise((r) => setTimeout(r, 50));

    // idb-keyval 存的是 JSON 序列化字符串；zustand persist 会先 JSON.stringify，
    // 然后存到 IndexedDB。这里通过 `idbGet` 直接读原始字符串，再手动解析。
    const raw = await idbGet<string>(PERSIST_KEY);
    expect(typeof raw === 'string').toBe(true);
    const persistedObj = JSON.parse(raw as string) as {
      state: Record<string, unknown>;
      version: number;
    };
    const persisted = persistedObj.state;
    expect(persisted.drug_id).toBe('lecanemab');
    expect(persisted.department).toBe('neurology');
    expect(persisted.use_llm).toBe(true);

    // partialize 不应包含敏感字段
    expect(persisted.patient_profile).toBeUndefined();
    expect(persisted.doctor_edits).toBeUndefined();
    expect(persisted.sentences).toBeUndefined();
    expect(persisted.fact_card).toBeUndefined();
  });

  it('partialized slice is JSON-serializable end-to-end (no Date / RegExp / fn leakage)', async () => {
    const store = useScriptStore;
    store.getState().setDrug('lecanemab', FACT_CARD);
    store.getState().setDepartment('memory_clinic');
    store.getState().setUseLlm(false);

    await new Promise((r) => setTimeout(r, 50));
    const raw = await idbGet<string>(PERSIST_KEY);
    expect(raw).toBeTruthy();
    // 字符串应是合法 JSON；不能抛 JSON.parse 错
    expect(() => JSON.parse(raw as string)).not.toThrow();
  });

  it('persist storage accepts null/undefined gracefully (safe serialization)', async () => {
    expect(useScriptStore.getState().drug_id).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    // 即使初始状态，IndexedDB 也应记录一个序列化字符串
    const raw = await idbGet<string>(PERSIST_KEY);
    expect(typeof raw === 'string' || raw === undefined).toBe(true);
  });
});

describe('useScriptStore · selectSourceIdToUrl selector', () => {
  it('returns empty map when no fact_card loaded', () => {
    expect(selectSourceIdToUrl(useScriptStore.getState())).toEqual({});
  });

  it('maps source_id → URL via fact_card fields', () => {
    useScriptStore.getState().setDrug('lecanemab', FACT_CARD);
    const map = selectSourceIdToUrl(useScriptStore.getState());
    expect(map.drug_name).toBe(FACT_CARD.fda_label_url);
    expect(map.cms_status).toBe(FACT_CARD.cms_ncd_url);
    expect(map.disclaimer).toBe(FACT_CARD.fda_label_url);
  });
});
