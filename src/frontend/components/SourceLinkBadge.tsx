/**
 * SourceLinkBadge · 证据回链徽章。
 *
 * 将每条脚手架句末的 `[source=N]`（N 为事实卡字段名）渲染为可点击链接。
 * 链接指向事实卡对应字段的公开 URL（FDA 标签 / CMS NCD），target=_blank。
 *
 * 当 source_id 在事实卡里没有映射（例如模板 fallback 返回非标准字段）时，
 * 降级为「纯文本 source_id」+ aria-disabled 提示。
 */

import type { FactCard } from '../../shared/types.js';

const SOURCE_LABEL: Record<string, string> = {
  drug_name: '药名',
  indication: '适应症',
  mmse_score: 'MMSE 评分',
  mmse_required: 'MMSE 范围',
  mri_freq: 'MRI 监测',
  mri_monitoring: 'MRI 监测',
  cms_status: 'CMS 报销',
  monthly_cost: '月费用',
  monthly_cost_usd_estimate: '月费用',
  alternative_drug: '替代药',
  disclaimer: '免责声明',
  cms_ncd: 'CMS NCD',
  fda_label: 'FDA 标签',
};

/** 字段名 → 公开 URL 的查找。 */
export function resolveSourceUrl(
  sourceId: string,
  card: FactCard | null,
): { url: string | null; label: string } {
  if (card === null) {
    return { url: null, label: SOURCE_LABEL[sourceId] ?? sourceId };
  }
  switch (sourceId) {
    case 'cms_status':
    case 'cms_ncd':
      return { url: card.cms_ncd_url, label: 'CMS NCD' };
    case 'fda_label':
    case 'drug_name':
    case 'indication':
    case 'mmse_score':
    case 'mmse_required':
    case 'mri_freq':
    case 'mri_monitoring':
    case 'monthly_cost':
    case 'monthly_cost_usd_estimate':
    case 'alternative_drug':
    case 'disclaimer':
      return { url: card.fda_label_url, label: SOURCE_LABEL[sourceId] ?? sourceId };
    default:
      // 未知字段：降级使用 fda_label_url（保持可点击 + 可审计）
      return { url: card.fda_label_url, label: SOURCE_LABEL[sourceId] ?? sourceId };
  }
}

interface SourceLinkBadgeProps {
  sourceId: string;
  factCard: FactCard | null;
}

/**
 * 紧凑的证据回链徽章：在每句末尾渲染为 `<a target="_blank" rel="noopener noreferrer">`。
 *
 * - 有 URL：渲染为「[来源: 药名 ↗]」蓝色下划线链接
 * - 无 URL（无 factCard）：渲染为「[来源: 字段名]」纯文本 + 灰色
 */
export default function SourceLinkBadge({ sourceId, factCard }: SourceLinkBadgeProps) {
  const { url, label } = resolveSourceUrl(sourceId, factCard);

  if (url === null) {
    return (
      <span className="source-badge source-badge--unresolved" aria-disabled="true">
        [来源: {label}]
      </span>
    );
  }

  return (
    <a
      className="source-badge"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`证据回链：${label}（${sourceId}）`}
      title={url}
    >
      [来源: {label} ↗]
    </a>
  );
}