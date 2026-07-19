/**
 * SelectDrug · 选药页（task 9 第一段）。
 *
 * - 拉取 GET /api/v1/cards
 * - 卡片网格：drug_name / indication / mmse_required / monthly_cost / fda_status / cms_status / isExpired
 * - 关键词筛选（drug_name + indication 命中）
 * - 排序：drug_name / monthly_cost / mmse_min
 * - 键盘可达：Tab 进入卡片网格，Enter / Space 选中；aria-label 与 focus-visible 焦点环
 * - 点击 → setDrug() + navigate('/patient')
 */

import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useScriptStore } from '../store/script_store';
import { getCard, listCards } from '../api/cards';
import type { FactCard } from '../../shared/types.js';

type SortKey = 'drug_name' | 'monthly_cost' | 'mmse_min';
type SortDir = 'asc' | 'desc';

interface CardWithDerived extends FactCard {
  isExpired?: boolean;
}

function drugName(card: CardWithDerived): string {
  return card.payload?.drug_name ?? card.drug_id;
}

function monthlyCost(card: CardWithDerived): number {
  return card.payload?.monthly_cost_usd_estimate ?? 0;
}

function mmseMin(card: CardWithDerived): number {
  return card.payload?.mmse_required?.min ?? 0;
}

function fdaStatusLabel(status: FactCard['fda_status']): string {
  if (status === 'accelerated_approval') return 'FDA 加速审批';
  if (status === 'approved') return 'FDA 已批准';
  return 'FDA 已退出/撤回';
}

function cmsStatusLabel(status: FactCard['cms_status']): string {
  if (status === 'covered_with_conditions') return 'CMS 限制性覆盖';
  if (status === 'not_covered') return 'CMS 不覆盖';
  return 'CMS 地区差异';
}

export default function SelectDrug() {
  const navigate = useNavigate();
  const setDrug = useScriptStore((state) => state.setDrug);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cards, setCards] = useState<CardWithDerived[]>([]);
  const [keyword, setKeyword] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('drug_name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [pendingDrugId, setPendingDrugId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        const list = (await listCards()) as CardWithDerived[];
        if (cancelled) return;
        setCards(list);
        setError(null);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    const base = kw
      ? cards.filter((card) => {
          const name = drugName(card).toLowerCase();
          const indication = card.payload?.indication?.toLowerCase() ?? '';
          return name.includes(kw) || indication.includes(kw);
        })
      : cards;
    const sorted = [...base].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'drug_name') cmp = drugName(a).localeCompare(drugName(b), 'zh-Hans-CN');
      else if (sortKey === 'monthly_cost') cmp = monthlyCost(a) - monthlyCost(b);
      else cmp = mmseMin(a) - mmseMin(b);
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [cards, keyword, sortKey, sortDir]);

  const onSelect = async (drugId: string) => {
    if (pendingDrugId !== null) return;
    setPendingDrugId(drugId);
    try {
      const card = await getCard(drugId);
      setDrug(card.drug_id, card);
      navigate('/patient');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingDrugId(null);
    }
  };

  return (
    <section aria-labelledby="select-drug-title" className="page-select-drug">
      <header className="page-header">
        <h2 id="select-drug-title">① 选药</h2>
        <p className="page-subtitle">
          从 {cards.length || '?'}-3 张事实卡中选一张；点击卡片进入「患者画像」。
        </p>
      </header>

      <div className="page-toolbar" role="toolbar" aria-label="筛选与排序">
        <label className="toolbar-field">
          <span className="toolbar-label">关键词</span>
          <input
            type="search"
            placeholder="药名 / 适应症"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            aria-label="按药名或适应症筛选"
          />
        </label>

        <label className="toolbar-field">
          <span className="toolbar-label">排序</span>
          <select
            value={sortKey}
            onChange={(event) => setSortKey(event.target.value as SortKey)}
            aria-label="排序字段"
          >
            <option value="drug_name">药名</option>
            <option value="monthly_cost">月费用估算</option>
            <option value="mmse_min">MMSE 下限</option>
          </select>
        </label>

        <button
          type="button"
          className="toolbar-toggle"
          onClick={() => setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
          aria-label={`切换排序方向：当前 ${sortDir === 'asc' ? '升序' : '降序'}`}
        >
          {sortDir === 'asc' ? '↑ 升序' : '↓ 降序'}
        </button>
      </div>

      {loading && (
        <p className="page-status" role="status" aria-live="polite">
          正在加载事实卡…
        </p>
      )}

      {error && (
        <div className="page-error" role="alert">
          <strong>加载失败：</strong>
          <span>{error}</span>
        </div>
      )}

      {!loading && !error && filtered.length === 0 && (
        <p className="page-status">没有匹配的事实卡。</p>
      )}

      <ul className="card-grid" role="list">
        {filtered.map((card) => {
          const mmseText = `${card.payload.mmse_required.min}–${card.payload.mmse_required.max}`;
          const costText = `约 $${monthlyCost(card).toLocaleString()} / 月`;
          const expired = card.isExpired === true;
          return (
            <li key={card.drug_id} className="card-grid-item">
              <button
                type="button"
                className={`drug-card${expired ? ' is-expired' : ''}`}
                onClick={() => onSelect(card.drug_id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    void onSelect(card.drug_id);
                  }
                }}
                disabled={pendingDrugId === card.drug_id}
                aria-label={`选择 ${drugName(card)}（${fdaStatusLabel(card.fda_status)}，${cmsStatusLabel(card.cms_status)}）`}
              >
                <div className="drug-card-header">
                  <h3 className="drug-card-name">{drugName(card)}</h3>
                  {expired && <span className="drug-card-tag tag-expired">已过期</span>}
                </div>
                <p className="drug-card-indication">{card.payload.indication}</p>
                <dl className="drug-card-meta">
                  <div>
                    <dt>MMSE</dt>
                    <dd>{mmseText}</dd>
                  </div>
                  <div>
                    <dt>月费用</dt>
                    <dd>{costText}</dd>
                  </div>
                  <div>
                    <dt>FDA</dt>
                    <dd>{fdaStatusLabel(card.fda_status)}</dd>
                  </div>
                  <div>
                    <dt>CMS</dt>
                    <dd>{cmsStatusLabel(card.cms_status)}</dd>
                  </div>
                </dl>
                <p className="drug-card-disclaimer">{card.payload.disclaimer}</p>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}