/**
 * 选药页 + 患者画像页冒烟测试（task 9）。
 *
 * 流程：
 *   1. 拉取 GET /api/v1/cards → 验证卡片渲染
 *   2. 关键词筛选 → 验证筛选生效
 *   3. 点击 lecanemab → setDrug + navigate('/patient')
 *   4. 验证 MMSE 越界 → 报错 + 按钮禁用
 *   5. 修复 MMSE + 选 radio → 点「下一步」→ navigate('/editor')
 *
 * 当前以 vitest + jsdom + React Testing Library 形式跑（Playwright 浏览器
 * 未在本环境安装）；后续启用 @playwright/test 时可平移为 .spec.ts。
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import App from '../../src/frontend/App';
import { useScriptStore } from '../../src/frontend/store/script_store';
import type { FactCard } from '../../src/shared/types';

const FACT_CARDS: FactCard[] = [
  {
    drug_id: 'lecanemab',
    version: 1,
    fda_label_url: 'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/lecanemab.pdf',
    cms_ncd_url: 'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
    fda_status: 'accelerated_approval',
    cms_status: 'covered_with_conditions',
    payload: {
      drug_name: 'Lecanemab (Leqembi)',
      indication: '用于符合标签条件的早期阿尔茨海默病人群；需由医生结合完整评估说明适用性。',
      mmse_required: { min: 22, max: 30 },
      mri_monitoring: { frequency: '治疗前及按标签安排 MRI 监测', interval_weeks: 4 },
      adverse_events: { aria_e: '标签列出的 ARIA-E 风险', aria_h: '标签列出的 ARIA-H 风险', other: ['输注相关反应'] },
      monthly_cost_usd_estimate: 26500,
      alternative_drug: 'memantine',
      disclaimer: '本卡仅整理 FDA/CMS 公开信息，不构成诊断、治疗或报销承诺。',
    },
    updated_at: '2025-01-15T00:00:00.000Z',
    ttl_days: 365,
  },
  {
    drug_id: 'donanemab',
    version: 1,
    fda_label_url: 'https://www.accessdata.fda.gov/drugsatfda_docs/label/2024/donanemab.pdf',
    cms_ncd_url: 'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=376',
    fda_status: 'accelerated_approval',
    cms_status: 'covered_with_conditions',
    payload: {
      drug_name: 'Donanemab (Kisunla)',
      indication: '用于符合标签条件的早期阿尔茨海默病人群。',
      mmse_required: { min: 20, max: 28 },
      mri_monitoring: { frequency: '治疗前及按标签安排 MRI 监测', interval_weeks: 4 },
      adverse_events: { aria_e: '标签列出的 ARIA-E 风险', aria_h: '标签列出的 ARIA-H 风险', other: ['输注相关反应'] },
      monthly_cost_usd_estimate: 24500,
      alternative_drug: 'memantine',
      disclaimer: '本卡仅整理 FDA/CMS 公开信息，不构成诊断、治疗或报销承诺。',
    },
    updated_at: '2025-02-01T00:00:00.000Z',
    ttl_days: 365,
  },
];

function mockFetchSuccess(): void {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/api/v1/cards')) {
      return new Response(JSON.stringify({ count: FACT_CARDS.length, cards: FACT_CARDS }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'GET' && /\/api\/v1\/cards\/[a-z0-9-]+/.test(url)) {
      const drugId = url.split('/').pop();
      const card = FACT_CARDS.find((c) => c.drug_id === drugId);
      if (card === undefined) {
        return new Response(JSON.stringify({ error: 'not_found', drug_id: drugId }), { status: 404 });
      }
      return new Response(JSON.stringify(card), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && url.endsWith('/api/v1/scripts/generate')) {
      return new Response(
        JSON.stringify({
          drug_id: 'lecanemab',
          fact_card_version: 1,
          model_version: 'disabled',
          fallback_used: true,
          attempts: 0,
          sentences: [
            { step_id: 'opening', order: 1, dept_variant: 'memory_clinic', text: 'opening', source_id: 'drug_name', source_field: 'drug_name', fallback_used: true },
            { step_id: 'mechanism', order: 2, dept_variant: 'memory_clinic', text: 'mechanism', source_id: 'mri_freq', source_field: 'mri_freq', fallback_used: true },
            { step_id: 'coverage', order: 3, dept_variant: 'memory_clinic', text: 'coverage', source_id: 'cms_status', source_field: 'cms_status', fallback_used: true },
            { step_id: 'monitoring', order: 4, dept_variant: 'memory_clinic', text: 'monitoring', source_id: 'mri_freq', source_field: 'mri_freq', fallback_used: true },
            { step_id: 'closing', order: 5, dept_variant: 'memory_clinic', text: 'closing', source_id: 'disclaimer', source_field: 'disclaimer', fallback_used: true },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'not_implemented' }), { status: 501 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

beforeEach(() => {
  useScriptStore.getState().resetAll();
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe('SelectDrug + PatientProfile smoke flow', () => {
  it('renders cards, filters, advances to patient profile, then to editor', async () => {
    mockFetchSuccess();

    render(
      <MemoryRouter initialEntries={['/drug']}>
        <App />
      </MemoryRouter>,
    );

    // 等待卡片列表
    expect(await screen.findByText('Lecanemab (Leqembi)')).toBeInTheDocument();
    expect(screen.getByText('Donanemab (Kisunla)')).toBeInTheDocument();

    // 关键词筛选
    const search = screen.getByLabelText('按药名或适应症筛选');
    fireEvent.change(search, { target: { value: 'lecanemab' } });
    await waitFor(() => {
      expect(screen.queryByText('Donanemab (Kisunla)')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Lecanemab (Leqembi)')).toBeInTheDocument();

    // 清空关键词
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getByText('Donanemab (Kisunla)')).toBeInTheDocument();
    });

    // 点击 lecanemab
    fireEvent.click(screen.getByText('Lecanemab (Leqembi)'));

    // 等待进入患者画像页：表单独有文案「使用本地 Ollama 草稿」
    await waitFor(() => {
      expect(screen.getByText(/使用本地 Ollama 草稿/)).toBeInTheDocument();
    });
    expect(screen.getByText(/当前药：/)).toBeInTheDocument();

    // 验证 MMSE 越界 → 报错 + 按钮禁用
    const mmse = screen.getByLabelText('MMSE 评分');
    fireEvent.change(mmse, { target: { value: '99' } });
    await waitFor(() => {
      expect(screen.getByText(/MMSE 应在/)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /下一步/ })).toBeDisabled();

    // 修复 MMSE + 选 radio
    fireEvent.change(mmse, { target: { value: '22' } });
    fireEvent.click(screen.getByLabelText('医患共同决策'));
    fireEvent.click(screen.getByLabelText('限制性覆盖'));

    // 验证按钮可用
    const next = screen.getByRole('button', { name: /下一步/ });
    expect(next).toBeEnabled();

    fireEvent.click(next);

    // 等待 navigate 到 /editor：编辑器渲染「脚手架编辑」标题（task 10 已实现）
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /脚手架编辑/ })).toBeInTheDocument();
    });

    // store 已被填充
    const state = useScriptStore.getState();
    expect(state.drug_id).toBe('lecanemab');
    expect(state.sentences).toHaveLength(5);
    expect(state.fallback_used).toBe(true);
  });
});