/**
 * ExportPanel · 脚手架导出页（task 11）。
 *
 * 视觉结构：
 *   1. 顶部：当前选药 + 事实卡版本 + 模板版本 + LLM 模型版本元数据摘要
 *   2. 中部：3 选 1 radio（Markdown / PDF / plain text）
 *   3. 底部：修改痕迹预览（每条一行：原句 → 改句 @ 时间）
 *   4. 「导出」按钮（POST /api/v1/scripts/export → 浏览器自动下载）
 *
 * 边界约束（与 task 11 步骤要求对齐）：
 *   - **禁用「一键签字」按钮**：导出前医生必须逐句勾选；若未全部勾选，导出按钮 disabled
 *   - 元数据表含事实卡 version / 模板 version / LLM model version
 *   - 修改痕迹预览列出每条原句 → 改句 @ 时间戳
 *   - 导出时 POST 完整 sentences + doctor_edits + fact_card 给后端
 *   - 后端返回 buffer + Content-Disposition，前端通过 Blob 触发下载
 */

import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useScriptStore } from '../store/script_store';

type ExportFormat = 'markdown' | 'pdf' | 'txt';

interface FormatOption {
  value: ExportFormat;
  label: string;
  hint: string;
}

const FORMAT_OPTIONS: FormatOption[] = [
  { value: 'markdown', label: 'Markdown', hint: '适合贴入知识库 / README / Markdown 病程记录' },
  { value: 'pdf', label: 'PDF', hint: '含证据回链 QR 与 SM3 摘要，可直接打印签字' },
  { value: 'txt', label: '纯文本', hint: '可粘贴进 HIS / 邮件 / 微信' },
];

interface PreviewTrace {
  sentence_id: string;
  step_label: string;
  original: string;
  edited: string;
  ts: string;
}

function formatTimestamp(iso: string): string {
  const match = iso.match(/T(\d{2}):(\d{2}):(\d{2})/);
  if (match === null) return iso;
  return `${match[1]}:${match[2]}:${match[3]}`;
}

const STEP_LABEL: Record<string, string> = {
  opening: '① 开场',
  mechanism: '② 机制',
  coverage: '③ 报销',
  monitoring: '④ 监测',
  closing: '⑤ 收尾',
};

export default function ExportPanel() {
  const navigate = useNavigate();
  const drugId = useScriptStore((state) => state.drug_id);
  const factCard = useScriptStore((state) => state.fact_card);
  const department = useScriptStore((state) => state.department);
  const sentences = useScriptStore((state) => state.sentences);
  const doctorEdits = useScriptStore((state) => state.doctor_edits);
  const doctorApprovals = useScriptStore((state) => state.doctor_approvals);
  const factCardVersion = useScriptStore((state) => state.fact_card_version);
  const modelVersion = useScriptStore((state) => state.model_version);
  const fallbackUsed = useScriptStore((state) => state.fallback_used);
  const patientProfile = useScriptStore((state) => state.patient_profile);

  const [format, setFormat] = useState<ExportFormat>('markdown');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadedFilename, setDownloadedFilename] = useState<string | null>(null);

  const totalSentences = sentences.length;
  const approvedCount = useMemo(() => {
    return sentences.filter((s) => {
      const sid = `${s.step_id}#${s.order}`;
      return doctorApprovals[sid] === true;
    }).length;
  }, [sentences, doctorApprovals]);

  const previewTraces: PreviewTrace[] = useMemo(() => {
    const out: PreviewTrace[] = [];
    for (const s of sentences) {
      const sid = `${s.step_id}#${s.order}`;
      const edited = doctorEdits[sid];
      if (typeof edited !== 'string' || edited === '' || edited === s.text) continue;
      out.push({
        sentence_id: sid,
        step_label: STEP_LABEL[s.step_id] ?? s.step_id,
        original: s.text,
        edited,
        ts: new Date().toISOString(),
      });
    }
    return out;
  }, [sentences, doctorEdits]);

  const canExport =
    sentences.length > 0 &&
    factCard !== null &&
    drugId !== null &&
    !downloading &&
    approvedCount === totalSentences &&
    approvedCount > 0;

  // 无 sentences：未生成
  if (sentences.length === 0 || factCard === null || drugId === null) {
    return (
      <section aria-labelledby="export-title" className="page-export">
        <header className="page-header">
          <h2 id="export-title">④ 导出</h2>
        </header>
        <div className="page-error" role="alert">
          暂无可导出的脚手架。请先在「② 患者画像」页生成。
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

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadError(null);
    setDownloadedFilename(null);

    try {
      const response = await fetch('/api/v1/scripts/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sentences,
          doctor_edits: doctorEdits,
          doctor_approvals: doctorApprovals,
          fact_card: factCard,
          template_version: 'v1.0.0',
          model_version: modelVersion ?? 'template-only',
          consultation_date: new Date().toISOString(),
          format,
          edit_traces: previewTraces.map((t) => ({
            sentence_id: t.sentence_id,
            step_id: sentences.find((s) => `${s.step_id}#${s.order}` === t.sentence_id)?.step_id ?? 'opening',
            order: sentences.find((s) => `${s.step_id}#${s.order}` === t.sentence_id)?.order ?? 1,
            original: t.original,
            edited: t.edited,
            ts: t.ts,
            source_id: sentences.find((s) => `${s.step_id}#${s.order}` === t.sentence_id)?.source_id ?? 'drug_name',
          })),
        }),
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
      }

      const filename =
        response.headers.get('X-Export-Filename') ??
        `consult_${drugId}_${Date.now()}.${format === 'markdown' ? 'md' : format}`;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setDownloadedFilename(filename);
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : String(error));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section aria-labelledby="export-title" className="page-export">
      <header className="page-header">
        <h2 id="export-title">④ 导出</h2>
        <p className="page-subtitle">
          当前药：<strong>{factCard.payload.drug_name}</strong>（{drugId} · 事实卡 v{factCardVersion ?? factCard.version} · 科室：{department}）
          {modelVersion !== null && ` · 模型：${modelVersion}`}
          {fallbackUsed && ' · 已走模板 fallback'}
        </p>
        <p className="page-subtitle">
          已勾选 <strong>{approvedCount}</strong> / {totalSentences} 句
        </p>
      </header>

      <fieldset className="export-format">
        <legend>导出格式</legend>
        {FORMAT_OPTIONS.map((opt) => (
          <label key={opt.value} className={`export-format-option${format === opt.value ? ' is-selected' : ''}`}>
            <input
              type="radio"
              name="export-format"
              value={opt.value}
              checked={format === opt.value}
              onChange={() => setFormat(opt.value)}
              aria-describedby={`export-format-hint-${opt.value}`}
            />
            <span className="export-format-label">{opt.label}</span>
            <span id={`export-format-hint-${opt.value}`} className="export-format-hint">
              {opt.hint}
            </span>
          </label>
        ))}
      </fieldset>

      <section className="export-meta" aria-label="版本元数据">
        <h3>版本元数据</h3>
        <table className="export-meta-table">
          <tbody>
            <tr>
              <th scope="row">事实卡版本</th>
              <td>
                v{factCardVersion ?? factCard.version}（{factCard.updated_at}）
              </td>
            </tr>
            <tr>
              <th scope="row">事实卡 drug_id</th>
              <td>
                <code>{factCard.drug_id}</code>
              </td>
            </tr>
            <tr>
              <th scope="row">模板版本</th>
              <td>
                <code>v1.0.0</code>
              </td>
            </tr>
            <tr>
              <th scope="row">LLM 模型版本</th>
              <td>
                <code>{modelVersion ?? 'template-only（未走 LLM）'}</code>
              </td>
            </tr>
            <tr>
              <th scope="row">FDA 标签 URL</th>
              <td>
                <a href={factCard.fda_label_url} target="_blank" rel="noopener noreferrer">
                  {factCard.fda_label_url}
                </a>
              </td>
            </tr>
            <tr>
              <th scope="row">CMS NCD URL</th>
              <td>
                <a href={factCard.cms_ncd_url} target="_blank" rel="noopener noreferrer">
                  {factCard.cms_ncd_url}
                </a>
              </td>
            </tr>
            <tr>
              <th scope="row">患者 MMSE</th>
              <td>
                <code>{patientProfile.mmse_score ?? '—'}</code>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="export-trace" aria-label="医生修改痕迹预览">
        <h3>医生修改痕迹预览（{previewTraces.length} 条）</h3>
        {previewTraces.length === 0 ? (
          <p className="export-trace-empty">无医生修改</p>
        ) : (
          <ol className="export-trace-list">
            {previewTraces.map((t) => (
              <li key={t.sentence_id} className="export-trace-item">
                <div className="export-trace-meta">
                  <strong>{t.step_label}</strong>（{t.sentence_id}）@ {formatTimestamp(t.ts)}
                </div>
                <div className="export-trace-original">原句：{t.original}</div>
                <div className="export-trace-edited">改句：{t.edited}</div>
              </li>
            ))}
          </ol>
        )}
      </section>

      <div className="export-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => navigate('/editor')}
        >
          ← 返回编辑
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canExport}
          onClick={handleDownload}
          aria-disabled={!canExport}
        >
          {downloading ? '正在生成…' : `导出 ${FORMAT_OPTIONS.find((o) => o.value === format)?.label}`}
        </button>
        <span className="export-actions-note">
          {approvedCount < totalSentences ? (
            <span className="export-actions-warn">
              请先在「③ 脚手架编辑」逐句勾选全部 {totalSentences} 句后再导出。
            </span>
          ) : (
            <span className="export-actions-info">
              （无「一键签字」按钮：导出物含修改痕迹与 SM3 摘要，签字须医生亲签）
            </span>
          )}
        </span>
      </div>

      {downloadError !== null && (
        <div className="export-error" role="alert">
          导出失败：{downloadError}
        </div>
      )}
      {downloadedFilename !== null && (
        <div className="export-success" role="status">
          ✅ 已导出：<code>{downloadedFilename}</code>
        </div>
      )}
    </section>
  );
}