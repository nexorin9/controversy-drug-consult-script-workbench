/**
 * PatientProfile · 患者画像页（task 9 第二段）。
 *
 * - MMSE 数字输入（0–30 整数；越界/空 → 校验失败，禁用「下一步」）
 * - 家属决策 radio（patient_decides / family_decides / shared / pending）
 * - 医保身份 radio（covered_with_conditions / not_covered / local_only / self_pay）
 * - 科室 radio（neurology / memory_clinic；切换触发 sentences 重置）
 * - 「使用本地 LLM」开关（默认 false：纯模板路径；无 Ollama 时也能跑）
 * - 「下一步」按钮：调 POST /api/v1/scripts/generate → 成功后 navigate('/editor')
 * - 键盘可达：Tab 顺序合理，错误信息 role=alert
 *
 * 患者画像**不**写入 IndexedDB（store.partialize 已剔除 patient_profile）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useScriptStore } from '../store/script_store';
import { generateScript, type GenerateScriptError } from '../api/cards';

const MMSE_MIN = 0;
const MMSE_MAX = 30;

function validateMmse(value: number | null): string | null {
  if (value === null) return '请填写 MMSE 评分';
  if (!Number.isInteger(value)) return 'MMSE 必须为整数';
  if (value < MMSE_MIN || value > MMSE_MAX) return `MMSE 应在 ${MMSE_MIN}–${MMSE_MAX}`;
  return null;
}

export default function PatientProfile() {
  const navigate = useNavigate();

  const drugId = useScriptStore((state) => state.drug_id);
  const factCard = useScriptStore((state) => state.fact_card);
  const department = useScriptStore((state) => state.department);
  const useLlm = useScriptStore((state) => state.use_llm);
  const patientProfile = useScriptStore((state) => state.patient_profile);
  const generationStatus = useScriptStore((state) => state.generation_status);

  const setDepartment = useScriptStore((state) => state.setDepartment);
  const setUseLlm = useScriptStore((state) => state.setUseLlm);
  const setPatientField = useScriptStore((state) => state.setPatientField);
  const beginGeneration = useScriptStore((state) => state.beginGeneration);
  const succeedGeneration = useScriptStore((state) => state.succeedGeneration);
  const failGeneration = useScriptStore((state) => state.failGeneration);

  const [mmseInput, setMmseInput] = useState<string>(
    patientProfile.mmse_score === null ? '' : String(patientProfile.mmse_score),
  );
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const mmseNumber = mmseInput.trim() === '' ? null : Number(mmseInput);
  const mmseError = validateMmse(mmseNumber);
  const familyChosen = patientProfile.family_decision !== '';
  const insuranceChosen = patientProfile.insurance_status !== '';
  const formValid = mmseError === null && familyChosen && insuranceChosen && drugId !== null;

  const onNext = async () => {
    if (!formValid || mmseNumber === null || drugId === null) return;
    setSubmitting(true);
    setServerError(null);
    beginGeneration();
    try {
      const result = await generateScript({
        drug_id: drugId,
        patient_profile: {
          mmse_score: mmseNumber,
          family_decision: patientProfile.family_decision,
          insurance_status: patientProfile.insurance_status,
        },
        department,
        use_llm: useLlm,
      });
      succeedGeneration({
        sentences: result.sentences,
        fallback_used: result.fallback_used,
        fact_card_version: result.fact_card_version,
        model_version: result.model_version,
        attempts: result.attempts,
      });
      navigate('/editor');
    } catch (e) {
      const wrapped = e instanceof Error ? e : new Error(String(e));
      let apiError: GenerateScriptError | null = null;
      try {
        const text = wrapped.message.replace(/^HTTP \d+:\s*/, '');
        apiError = JSON.parse(text) as GenerateScriptError;
      } catch {
        // not a parseable JSON body — keep as raw error
      }
      if (apiError !== null) {
        const detail = apiError.message ?? apiError.error;
        setServerError(`生成失败：${detail}`);
        failGeneration(detail, []);
      } else {
        setServerError(`生成失败：${wrapped.message}`);
        failGeneration(wrapped.message, []);
      }
    } finally {
      setSubmitting(false);
    }
  };

  // Track the department value we last successfully generated against, so a
  // switch can auto-regenerate (task 21: 切换触发 regenerate).
  const lastGeneratedDeptRef = useRef<typeof department | null>(null);

  const regenerateForDeptSwitch = useCallback(async () => {
    if (!formValid || mmseNumber === null || drugId === null) return;
    setSubmitting(true);
    setServerError(null);
    beginGeneration();
    try {
      const result = await generateScript({
        drug_id: drugId,
        patient_profile: {
          mmse_score: mmseNumber,
          family_decision: patientProfile.family_decision,
          insurance_status: patientProfile.insurance_status,
        },
        department,
        use_llm: useLlm,
      });
      succeedGeneration({
        sentences: result.sentences,
        fallback_used: result.fallback_used,
        fact_card_version: result.fact_card_version,
        model_version: result.model_version,
        attempts: result.attempts,
      });
    } catch (e) {
      const wrapped = e instanceof Error ? e : new Error(String(e));
      setServerError(`切换科室后自动重新生成失败：${wrapped.message}`);
      failGeneration(wrapped.message, []);
    } finally {
      setSubmitting(false);
    }
  }, [
    formValid,
    mmseNumber,
    drugId,
    department,
    useLlm,
    patientProfile.family_decision,
    patientProfile.insurance_status,
    beginGeneration,
    succeedGeneration,
    failGeneration,
  ]);

  // When the user switches department, the store clears sentences (setDepartment).
  // If the form is already valid AND the user has previously generated (i.e. they
  // came back to /patient from /editor to change the variant), auto-regenerate
  // so the new variant's 5 段 overwrite the stale ones without a manual click.
  useEffect(() => {
    if (
      lastGeneratedDeptRef.current !== null &&
      lastGeneratedDeptRef.current !== department &&
      formValid &&
      drugId !== null
    ) {
      void regenerateForDeptSwitch();
    }
    // We intentionally only react to `department` (and the form validity / drug)
    // to avoid retriggering on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [department, formValid, drugId]);

  // After a successful generation, record the department so a future switch is
  // treated as "stale regenerate" rather than "first run".
  useEffect(() => {
    if (generationStatus === 'success' && drugId !== null) {
      lastGeneratedDeptRef.current = department;
    }
  }, [generationStatus, department, drugId]);

  if (drugId === null) {
    return (
      <section aria-labelledby="patient-title" className="page-patient">
        <h2 id="patient-title">② 患者画像</h2>
        <div className="page-error" role="alert">
          请先在「① 选药」页选择一张事实卡。
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => navigate('/drug')}
            style={{ marginLeft: 12 }}
          >
            去选药
          </button>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="patient-title" className="page-patient">
      <header className="page-header">
        <h2 id="patient-title">② 患者画像</h2>
        {factCard && (
          <p className="page-subtitle">
            当前药：<strong>{factCard.payload.drug_name}</strong>（{factCard.drug_id}）
          </p>
        )}
      </header>

      <form
        className="patient-form"
        onSubmit={(event) => {
          event.preventDefault();
          void onNext();
        }}
        aria-describedby="patient-help"
      >
        <p id="patient-help" className="form-help">
          所有字段仅保存在浏览器本地（IndexedDB / 内存），不上送后端持久化。
        </p>

        <fieldset className="form-field">
          <legend>MMSE 评分（0–30 整数）</legend>
          <input
            type="number"
            inputMode="numeric"
            min={MMSE_MIN}
            max={MMSE_MAX}
            step={1}
            value={mmseInput}
            onChange={(event) => {
              setMmseInput(event.target.value);
              const value = event.target.value.trim() === '' ? null : Number(event.target.value);
              setPatientField('mmse_score', value);
            }}
            aria-label="MMSE 评分"
            aria-invalid={mmseError !== null}
            aria-describedby={mmseError ? 'mmse-error' : undefined}
            required
          />
          {mmseError && (
            <p id="mmse-error" className="form-error" role="alert">
              {mmseError}
            </p>
          )}
        </fieldset>

        <fieldset className="form-field">
          <legend>家属决策参与</legend>
          <div className="radio-group">
            {[
              { value: 'patient_decides', label: '患者本人决策' },
              { value: 'shared', label: '医患共同决策' },
              { value: 'family_decides', label: '家属主导' },
              { value: 'pending', label: '待定/暂缓' },
            ].map((option) => (
              <label key={option.value} className="radio-row">
                <input
                  type="radio"
                  name="family_decision"
                  value={option.value}
                  checked={patientProfile.family_decision === option.value}
                  onChange={() => setPatientField('family_decision', option.value as typeof patientProfile.family_decision)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="form-field">
          <legend>医保身份</legend>
          <div className="radio-group">
            {[
              { value: 'covered_with_conditions', label: '限制性覆盖' },
              { value: 'not_covered', label: '不覆盖' },
              { value: 'local_only', label: '地区差异' },
              { value: 'self_pay', label: '自费' },
            ].map((option) => (
              <label key={option.value} className="radio-row">
                <input
                  type="radio"
                  name="insurance_status"
                  value={option.value}
                  checked={patientProfile.insurance_status === option.value}
                  onChange={() => setPatientField('insurance_status', option.value as typeof patientProfile.insurance_status)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="form-field">
          <legend>科室（切换会重新生成 5 段）</legend>
          <div className="radio-group">
            {[
              { value: 'neurology', label: '神经内科' },
              { value: 'memory_clinic', label: '记忆门诊' },
            ].map((option) => (
              <label key={option.value} className="radio-row">
                <input
                  type="radio"
                  name="department"
                  value={option.value}
                  checked={department === option.value}
                  onChange={() => setDepartment(option.value as typeof department)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="form-field">
          <legend>生成策略</legend>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={useLlm}
              onChange={(event) => setUseLlm(event.target.checked)}
            />
            <span>使用本地 Ollama 草稿（无 Ollama 自动回退纯模板）</span>
          </label>
        </fieldset>

        {serverError && (
          <div className="page-error" role="alert">
            <strong>{serverError}</strong>
          </div>
        )}

        <div className="form-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => navigate('/drug')}
            disabled={submitting}
          >
            ← 重选药物
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!formValid || submitting}
            aria-disabled={!formValid || submitting}
          >
            {submitting ? '生成中…' : '下一步 → 编辑器'}
          </button>
        </div>
      </form>
    </section>
  );
}