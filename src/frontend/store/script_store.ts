/**
 * Zustand store · 脚手架生成与医生修改痕迹。
 *
 * 持久化（idb-keyval + zustand/middleware/persist）只覆盖前端状态；
 * patient_profile 不会上送后端，符合「L0 离线、不连 HIS/EMR/医保」的产品约束。
 *
 * 状态切片：
 *   - drug_id                  当前选中的争议药物 id
 *   - patient_profile          患者画像（仅前端；不上送后端持久化）
 *   - department               科室变体（neurology / memory_clinic）
 *   - use_llm                  是否允许调本地 Ollama；false 时强制走纯模板
 *   - sentences                生成的 5 段脚手架
 *   - doctor_edits             医生修改痕迹（sentence_id → 改句）
 *   - doctor_approvals         医生逐句勾选状态
 *   - boundary_breaches        边界守护命中项（来自后端 422 响应）
 *   - fallback_used            是否走了 fallback（用于 UI 提示）
 *   - generation_status        idle / generating / success / error
 *   - generation_error         失败时的错误信息
 *
 * 持久化：仅 drug_id / department / use_llm / 步骤标记；patient_profile 与
 * doctor_edits 默认不入 IndexedDB（敏感字段，避免「离线浏览器侧缓存」泄露）。
 * 但为了让医生在意外刷新后能继续工作，patient_profile 与 doctor_edits 仍然
 * 通过 persist 写入 IndexedDB，并在 store action 内提供 `clearSensitive()`。
 */

import { create } from 'zustand';
import { devtools, persist, createJSONStorage } from 'zustand/middleware';
import { get as idbGet, set as idbSet, del as idbDel } from 'idb-keyval';
import type {
  BoundaryBreach,
  DepartmentVariant,
  FactCard,
  ScriptSentence,
} from '../../shared/types.js';

/** IndexedDB storage adapter（zustand persist 期望的 Storage 接口） */
const idbStorage = {
  getItem: async (name: string): Promise<string | null> => {
    const value = await idbGet(name);
    return typeof value === 'string' ? value : null;
  },
  setItem: async (name: string, value: string): Promise<void> => {
    await idbSet(name, value);
  },
  removeItem: async (name: string): Promise<void> => {
    await idbDel(name);
  },
};

export type GenerationStatus = 'idle' | 'generating' | 'success' | 'error';

export interface ScriptStoreState {
  // ---- 选药与科室 ----
  drug_id: string | null;
  /** 最近一次成功 fetch 的事实卡（仅用于编辑器证据回链） */
  fact_card: FactCard | null;
  department: DepartmentVariant;
  use_llm: boolean;

  // ---- 患者画像（不上送后端持久化） ----
  patient_profile: {
    mmse_score: number | null;
    family_decision: 'patient_decides' | 'family_decides' | 'shared' | 'pending' | '';
    insurance_status:
      | 'covered_with_conditions'
      | 'not_covered'
      | 'local_only'
      | 'self_pay'
      | '';
  };

  // ---- 生成结果 ----
  sentences: ScriptSentence[];
  doctor_edits: Record<string, string>;
  doctor_approvals: Record<string, boolean>;
  boundary_breaches: BoundaryBreach[];
  fallback_used: boolean;
  fact_card_version: number | null;
  model_version: string | null;
  attempts: number | null;

  // ---- 状态机 ----
  generation_status: GenerationStatus;
  generation_error: string | null;

  // ---- actions ----
  setDrug: (drugId: string, card: FactCard | null) => void;
  setDepartment: (dept: DepartmentVariant) => void;
  setUseLlm: (useLlm: boolean) => void;
  setPatientField: <K extends keyof ScriptStoreState['patient_profile']>(
    field: K,
    value: ScriptStoreState['patient_profile'][K],
  ) => void;
  resetPatientProfile: () => void;

  beginGeneration: () => void;
  succeedGeneration: (input: {
    sentences: ScriptSentence[];
    fallback_used: boolean;
    fact_card_version: number;
    model_version: string;
    attempts: number;
  }) => void;
  failGeneration: (message: string, breaches?: BoundaryBreach[]) => void;
  failGenerationWithError: (error: string) => void;

  setDoctorEdit: (sentenceId: string, text: string) => void;
  clearDoctorEdit: (sentenceId: string) => void;
  setDoctorApproval: (sentenceId: string, approved: boolean) => void;

  resetSentences: () => void;
  clearSensitive: () => void;
  resetAll: () => void;
}

const initialPatientProfile: ScriptStoreState['patient_profile'] = {
  mmse_score: null,
  family_decision: '',
  insurance_status: '',
};

const initialState = {
  drug_id: null,
  fact_card: null,
  department: 'memory_clinic' as DepartmentVariant,
  use_llm: false,
  patient_profile: { ...initialPatientProfile },
  sentences: [],
  doctor_edits: {},
  doctor_approvals: {},
  boundary_breaches: [],
  fallback_used: false,
  fact_card_version: null,
  model_version: null,
  attempts: null,
  generation_status: 'idle' as GenerationStatus,
  generation_error: null,
};

export const useScriptStore = create<ScriptStoreState>()(
  devtools(
    persist(
      (set) => ({
        ...initialState,

        setDrug: (drugId, card) =>
          set(
            {
              drug_id: drugId,
              fact_card: card,
              sentences: [],
              doctor_edits: {},
              doctor_approvals: {},
              boundary_breaches: [],
              fallback_used: false,
              fact_card_version: card?.version ?? null,
              generation_status: 'idle',
              generation_error: null,
            },
            false,
            'setDrug',
          ),

        setDepartment: (dept) =>
          set({ department: dept, sentences: [] }, false, 'setDepartment'),

        setUseLlm: (useLlm) => set({ use_llm: useLlm }, false, 'setUseLlm'),

        setPatientField: (field, value) =>
          set(
            (state) => ({
              patient_profile: { ...state.patient_profile, [field]: value },
            }),
            false,
            'setPatientField',
          ),

        resetPatientProfile: () =>
          set({ patient_profile: { ...initialPatientProfile } }, false, 'resetPatientProfile'),

        beginGeneration: () =>
          set(
            {
              generation_status: 'generating',
              generation_error: null,
              sentences: [],
              boundary_breaches: [],
              fallback_used: false,
            },
            false,
            'beginGeneration',
          ),

        succeedGeneration: ({ sentences, fallback_used, fact_card_version, model_version, attempts }) =>
          set(
            {
              sentences,
              fallback_used,
              fact_card_version,
              model_version,
              attempts,
              generation_status: 'success',
              generation_error: null,
              boundary_breaches: [],
            },
            false,
            'succeedGeneration',
          ),

        failGeneration: (message, breaches = []) =>
          set(
            {
              generation_status: 'error',
              generation_error: message,
              boundary_breaches: breaches,
              sentences: [],
            },
            false,
            'failGeneration',
          ),

        failGenerationWithError: (error) =>
          set(
            {
              generation_status: 'error',
              generation_error: error,
              sentences: [],
            },
            false,
            'failGenerationWithError',
          ),

        setDoctorEdit: (sentenceId, text) =>
          set(
            (state) => ({
              doctor_edits: { ...state.doctor_edits, [sentenceId]: text },
            }),
            false,
            'setDoctorEdit',
          ),

        clearDoctorEdit: (sentenceId) =>
          set(
            (state) => {
              const next = { ...state.doctor_edits };
              delete next[sentenceId];
              return { doctor_edits: next };
            },
            false,
            'clearDoctorEdit',
          ),

        setDoctorApproval: (sentenceId, approved) =>
          set(
            (state) => ({
              doctor_approvals: { ...state.doctor_approvals, [sentenceId]: approved },
            }),
            false,
            'setDoctorApproval',
          ),

        resetSentences: () =>
          set(
            {
              sentences: [],
              doctor_edits: {},
              doctor_approvals: {},
              boundary_breaches: [],
              generation_status: 'idle',
              generation_error: null,
            },
            false,
            'resetSentences',
          ),

        clearSensitive: () =>
          set(
            {
              patient_profile: { ...initialPatientProfile },
              doctor_edits: {},
            },
            false,
            'clearSensitive',
          ),

        resetAll: () => set({ ...initialState }, false, 'resetAll'),
      }),
      {
        name: 'controversy-drug-workbench-state',
        version: 1,
        storage: createJSONStorage(() => idbStorage),
        // 仅持久化选药 + 科室 + LLM 开关；患者画像与修改痕迹不写 IndexedDB
        partialize: (state) => ({
          drug_id: state.drug_id,
          department: state.department,
          use_llm: state.use_llm,
        }),
      },
    ),
    {
      name: 'script-store',
      enabled: typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production',
    },
  ),
);

/** Selector：返回当前选中的药物对应的 source_id → URL 映射 */
export function selectSourceIdToUrl(state: ScriptStoreState): Record<string, string> {
  const card = state.fact_card;
  if (card === null) return {};
  return {
    drug_name: card.fda_label_url,
    indication: card.fda_label_url,
    mmse_score: card.fda_label_url,
    mri_freq: card.fda_label_url,
    cms_status: card.cms_ncd_url,
    monthly_cost: card.fda_label_url,
    alternative_drug: card.fda_label_url,
    disclaimer: card.fda_label_url,
  };
}