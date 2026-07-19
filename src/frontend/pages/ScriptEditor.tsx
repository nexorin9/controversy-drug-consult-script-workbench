/**
 * ScriptEditor · 脚手架编辑器页（task 10）。
 *
 * 视觉结构：
 *   1. 顶部 LLM 不可用黄条（仅当 fallback_used=true 时显示）
 *   2. 顶部 BoundaryWarning 红条（仅当 boundary_breaches.length>0 时显示）
 *   3. 5 段 SentenceCard 顺序渲染
 *   4. 底部「导出」按钮（禁用「一键签字」）
 *   5. 顶部 fact_card / model / attempts / breach_count 元数据摘要
 *
 * 边界约束：
 *   - 不提供「一键签字」按钮（医生必须逐句勾选）
 *   - 修改痕迹写入 store，由 task 11 ExportPanel 渲染为导出文件的一部分
 *   - 句子的边界拦截事件显示在对应 SentenceCard 内（红框 + 命中详情）
 */

import { useNavigate } from 'react-router-dom';
import SentenceCard from '../components/SentenceCard';
import BoundaryWarning from '../components/BoundaryWarning';
import { useScriptStore } from '../store/script_store';
import type { BoundaryBreach } from '../../shared/types.js';

export default function ScriptEditor() {
  const navigate = useNavigate();

  const drugId = useScriptStore((state) => state.drug_id);
  const factCard = useScriptStore((state) => state.fact_card);
  const department = useScriptStore((state) => state.department);
  const sentences = useScriptStore((state) => state.sentences);
  const breaches = useScriptStore((state) => state.boundary_breaches);
  const fallbackUsed = useScriptStore((state) => state.fallback_used);
  const factCardVersion = useScriptStore((state) => state.fact_card_version);
  const modelVersion = useScriptStore((state) => state.model_version);
  const attempts = useScriptStore((state) => state.attempts);
  const doctorApprovals = useScriptStore((state) => state.doctor_approvals);
  const resetSentences = useScriptStore((state) => state.resetSentences);

  // 把 boundary_breaches 按 sentence_id 分桶（便于 SentenceCard 取自己那条）
  const breachesBySentenceId = new Map<string, BoundaryBreach[]>();
  for (const b of breaches) {
    const list = breachesBySentenceId.get(b.sentence_id) ?? [];
    list.push(b);
    breachesBySentenceId.set(b.sentence_id, list);
  }

  // 无 sentences：未生成（用户绕过了 /patient 或 generation_status=error）
  if (sentences.length === 0) {
    return (
      <section aria-labelledby="editor-title" className="page-editor">
        <header className="page-header">
          <h2 id="editor-title">③ 脚手架编辑</h2>
        </header>
        <div className="page-error" role="alert">
          暂无可编辑的脚手架。请先在「② 患者画像」页生成。
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => navigate('/patient')}
            style={{ marginLeft: 12 }}
          >
            去生成
          </button>
        </div>
      </section>
    );
  }

  // 通过 selector 订阅 doctor_approvals；setDoctorApproval 触发 store 更新时，
  // ScriptEditor 会重新渲染，已勾选计数实时更新。
  const approvedCount = sentences.filter((s) => {
    const sid = `${s.step_id}#${s.order}`;
    return doctorApprovals[sid] === true;
  }).length;

  return (
    <section aria-labelledby="editor-title" className="page-editor">
      <header className="page-header">
        <h2 id="editor-title">③ 脚手架编辑</h2>
        {factCard && (
          <p className="page-subtitle">
            当前药：<strong>{factCard.payload.drug_name}</strong>
            （{drugId} · 事实卡 v{factCardVersion ?? factCard.version} · 科室：{department}）
            {modelVersion !== null && ` · 模型：${modelVersion}`}
            {attempts !== null && ` · 尝试：${attempts}`}
          </p>
        )}
        <p className="page-subtitle">
          已勾选 <strong>{approvedCount}</strong> / {sentences.length} 句
          {breaches.length > 0 && (
            <>
              {' · '}
              <span className="editor-breach-count">边界守护拦截 {breaches.length} 处</span>
            </>
          )}
        </p>
      </header>

      {fallbackUsed && (
        <div className="llm-banner" role="status" aria-live="polite">
          <span className="llm-banner-icon" aria-hidden="true">
            ℹ
          </span>
          <strong>本次未走 LLM 草稿</strong>
          <span className="llm-banner-sub">
            （已自动回退到纯模板；如需 LLM 草稿，请在「患者画像」页勾选「使用本地 Ollama」并启动 Ollama）
          </span>
        </div>
      )}

      <BoundaryWarning breaches={breaches} />

      <ol className="sentence-card-list" aria-label="5 段脚手架">
        {sentences.map((s, idx) => {
          const sid = `${s.step_id}#${s.order}`;
          return (
            <li key={sid} className="sentence-card-list-item">
              <SentenceCard
                sentence={s}
                breachesForSentence={breachesBySentenceId.get(sid) ?? []}
                index={idx}
                total={sentences.length}
              />
            </li>
          );
        })}
      </ol>

      <div className="editor-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => navigate('/patient')}
        >
          ← 重新生成
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            resetSentences();
            navigate('/patient');
          }}
          aria-label="清除当前脚手架并返回患者画像页"
        >
          清除并返回
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => navigate('/export')}
        >
          下一步：导出 →
        </button>
        <span className="editor-actions-note">
          （无「一键签字」按钮：请逐句勾选后再导出）
        </span>
      </div>
    </section>
  );
}