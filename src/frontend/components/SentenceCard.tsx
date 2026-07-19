/**
 * SentenceCard · 单句脚手架渲染卡片。
 *
 * 视觉结构：
 *   1. 顶部 step 标签（opening / mechanism / coverage / monitoring / closing）
 *   2. 原文（含 SourceLinkBadge 证据回链徽章）
 *   3. 医生修改 textarea（onChange → setDoctorEdit(sentence_id, text) + 时间戳）
 *   4. 修改痕迹行（仅当存在 doctor_edits[sentence_id] 时显示）
 *   5. 「勾选」checkbox（写入 script_store.doctor_approvals）
 *
 * 键盘 Tab 顺序：checkbox → textarea → 编辑/勾选提示
 * 拦截事件红框：当 store.boundary_breaches 含本句 → 整卡加 is-breach 红框
 */

import { useId, useState } from 'react';
import type { BoundaryBreach, ScriptSentence } from '../../shared/types.js';
import { useScriptStore } from '../store/script_store';
import SourceLinkBadge from './SourceLinkBadge';

interface SentenceCardProps {
  sentence: ScriptSentence;
  breachesForSentence: BoundaryBreach[];
  index: number;
  total: number;
}

const STEP_LABEL: Record<ScriptSentence['step_id'], string> = {
  opening: '① 开场',
  mechanism: '② 机制',
  coverage: '③ 报销',
  monitoring: '④ 监测',
  closing: '⑤ 收尾',
};

function formatTimestamp(iso: string | null): string {
  if (iso === null) return '';
  // 简化展示：HH:mm:ss（与 spec.md 一致）
  const match = iso.match(/T(\d{2}):(\d{2}):(\d{2})/);
  if (match === null) return iso;
  return `${match[1]}:${match[2]}:${match[3]}`;
}

export default function SentenceCard({
  sentence,
  breachesForSentence,
  index,
  total,
}: SentenceCardProps) {
  const sentenceId = `${sentence.step_id}#${sentence.order}`;
  const textareaId = useId();
  const checkboxId = useId();

  const doctorEdit = useScriptStore((state) => state.doctor_edits[sentenceId] ?? '');
  const approved = useScriptStore((state) => state.doctor_approvals[sentenceId] ?? false);
  const factCard = useScriptStore((state) => state.fact_card);

  const setDoctorEdit = useScriptStore((state) => state.setDoctorEdit);
  const clearDoctorEdit = useScriptStore((state) => state.clearDoctorEdit);
  const setDoctorApproval = useScriptStore((state) => state.setDoctorApproval);

  const [editedAt, setEditedAt] = useState<string | null>(null);

  const onEditChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value;
    if (next.length === 0) {
      clearDoctorEdit(sentenceId);
      setEditedAt(null);
    } else {
      setDoctorEdit(sentenceId, next);
      setEditedAt(new Date().toISOString());
    }
  };

  const hasEdit = doctorEdit.length > 0;
  const hasBreach = breachesForSentence.length > 0;

  return (
    <article
      className={`sentence-card${hasBreach ? ' is-breach' : ''}${approved ? ' is-approved' : ''}`}
      aria-labelledby={`sentence-${sentenceId}-label`}
      data-step-id={sentence.step_id}
      data-sentence-id={sentenceId}
    >
      <header className="sentence-card-header">
        <span className="sentence-card-step">{STEP_LABEL[sentence.step_id]}</span>
        <span className="sentence-card-position">
          {index + 1} / {total}
        </span>
        {sentence.fallback_used && (
          <span className="sentence-card-fallback" title="本次未走 LLM，已自动回退到纯模板">
            （模板 fallback）
          </span>
        )}
      </header>

      <p id={`sentence-${sentenceId}-label`} className="sentence-card-text">
        {sentence.text}
        <SourceLinkBadge sourceId={sentence.source_id} factCard={factCard} />
      </p>

      {hasBreach && (
        <div className="sentence-card-breach" role="alert">
          <strong>本句被边界守护拦截：</strong>
          <ul>
            {breachesForSentence.map((b) => (
              <li key={`${b.type}-${b.pattern_index}`}>
                <span className="sentence-card-breach-rule">{b.rule_intent}</span>
                <span>命中：「{b.matched}」</span>
              </li>
            ))}
          </ul>
          <p className="sentence-card-breach-hint">
            请修改原文，或在下方 textarea 重写整句后勾选确认。
          </p>
        </div>
      )}

      <div className="sentence-card-edit">
        <label htmlFor={textareaId} className="sentence-card-edit-label">
          医生修改（如需）
        </label>
        <textarea
          id={textareaId}
          className="sentence-card-textarea"
          rows={3}
          value={doctorEdit}
          onChange={onEditChange}
          placeholder="直接编辑此句；留空则保留脚手架原文"
          aria-label={`医生修改 ${STEP_LABEL[sentence.step_id]}`}
          aria-describedby={`sentence-${sentenceId}-hint`}
        />
        <p id={`sentence-${sentenceId}-hint`} className="sentence-card-edit-hint">
          修改痕迹会在导出时写入 Markdown / PDF（修改时间 + 原句 + 改句）。
        </p>
      </div>

      {hasEdit && (
        <p className="sentence-card-trace" aria-live="polite">
          <span className="sentence-card-trace-label">修改痕迹：</span>
          <span className="sentence-card-trace-from">{sentence.text}</span>
          <span aria-hidden="true"> → </span>
          <span className="sentence-card-trace-to">{doctorEdit}</span>
          {editedAt !== null && (
            <span className="sentence-card-trace-ts"> @ {formatTimestamp(editedAt)}</span>
          )}
        </p>
      )}

      <div className="sentence-card-approval">
        <label htmlFor={checkboxId} className="sentence-card-approval-label">
          <input
            id={checkboxId}
            type="checkbox"
            checked={approved}
            onChange={(event) => setDoctorApproval(sentenceId, event.target.checked)}
            aria-label={`勾选 ${STEP_LABEL[sentence.step_id]} 已阅读`}
          />
          <span>已阅读并确认本句</span>
        </label>
        <span className="sentence-card-source-meta">
          来源字段：<code>{sentence.source_field}</code>
          {sentence.model_version !== undefined && (
            <>
              {' '}
              · 模型：<code>{sentence.model_version}</code>
            </>
          )}
        </span>
      </div>
    </article>
  );
}