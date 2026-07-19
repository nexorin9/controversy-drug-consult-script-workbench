/**
 * BoundaryWarning · 边界守护拦截事件红条。
 *
 * 当 boundary_guard 命中 3 道规则中的任意一道（不出诊疗建议 / 不出剂量 /
 * 不替医生判定），UI 在编辑器顶部展示红条 + 命中详情，并要求医生修改或
 * 勾选忽略（忽略勾选由 store.doctor_approvals 控制，不在本组件职责）。
 *
 * 命中条目按 type 分组：相同规则的命中合并展示，减少视觉噪音。
 */

import type { BoundaryBreach } from '../../shared/types.js';

const TYPE_LABEL: Record<BoundaryBreach['type'], string> = {
  no_treatment_advice: '不得输出诊疗建议',
  no_dosage: '不得输出剂量',
  no_doctor_judgment: '不得替医生判定',
};

interface BoundaryWarningProps {
  breaches: BoundaryBreach[];
}

export default function BoundaryWarning({ breaches }: BoundaryWarningProps) {
  if (breaches.length === 0) return null;

  // 按 type 分组（保留每个 step_id 的命中样例）
  const grouped = new Map<BoundaryBreach['type'], BoundaryBreach[]>();
  for (const b of breaches) {
    const list = grouped.get(b.type) ?? [];
    list.push(b);
    grouped.set(b.type, list);
  }

  return (
    <div
      className="boundary-warning"
      role="alert"
      aria-live="assertive"
      aria-label="边界守护拦截事件"
    >
      <div className="boundary-warning-header">
        <span className="boundary-warning-icon" aria-hidden="true">
          ⚠
        </span>
        <strong>边界守护已拦截 {breaches.length} 处</strong>
        <span className="boundary-warning-sub">
          （详见对应 SentenceCard 红框；导出前请确认处理）
        </span>
      </div>
      <ul className="boundary-warning-list">
        {Array.from(grouped.entries()).map(([type, items]) => (
          <li key={type} className="boundary-warning-group">
            <span className="boundary-warning-rule">{TYPE_LABEL[type]}</span>
            <span className="boundary-warning-count">{items.length} 处</span>
            <ul className="boundary-warning-items">
              {items.map((b) => (
                <li key={`${b.type}-${b.sentence_id}`} className="boundary-warning-item">
                  <code className="boundary-warning-id">{b.sentence_id}</code>
                  <span className="boundary-warning-matched">
                    命中：「{b.matched}」
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}