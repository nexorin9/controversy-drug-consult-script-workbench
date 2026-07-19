/**
 * 脚手架编辑器页冒烟测试（task 10）。
 *
 * 流程：
 *   1. mock fetch：cards 列表 + cards/:id + scripts/generate 返回 5 段带 source
 *   2. 进入 /drug → 选 lecanemab → /patient → 填 MMSE=22 → /editor
 *   3. 验证 5 段 SentenceCard 全部渲染 + SourceLinkBadge 渲染为 <a>
 *   4. 验证每句 SourceLinkBadge href 指向 factCard.fda_label_url 或 cms_ncd_url
 *   5. 修改第 1 句 → 验证修改痕迹行出现 + store.doctor_edits 写入
 *   6. 勾选 5 句 → 验证 store.doctor_approvals 写入
 *   7. 验证无「一键签字」按钮
 *   8. 验证 BoundaryWarning 在 breaches 非空时显示
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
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
];

function mockFetch(): void {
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
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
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
            {
              step_id: 'opening',
              order: 1,
              dept_variant: 'memory_clinic',
              text: 'opening 原文',
              source_id: 'drug_name',
              source_field: 'drug_name',
              fallback_used: true,
            },
            {
              step_id: 'mechanism',
              order: 2,
              dept_variant: 'memory_clinic',
              text: 'mechanism 原文',
              source_id: 'mri_monitoring',
              source_field: 'mri_monitoring',
              fallback_used: true,
            },
            {
              step_id: 'coverage',
              order: 3,
              dept_variant: 'memory_clinic',
              text: 'coverage 原文',
              source_id: 'cms_status',
              source_field: 'cms_status',
              fallback_used: true,
            },
            {
              step_id: 'monitoring',
              order: 4,
              dept_variant: 'memory_clinic',
              text: 'monitoring 原文',
              source_id: 'mri_monitoring',
              source_field: 'mri_monitoring',
              fallback_used: true,
            },
            {
              step_id: 'closing',
              order: 5,
              dept_variant: 'memory_clinic',
              text: 'closing 原文',
              source_id: 'disclaimer',
              source_field: 'disclaimer',
              fallback_used: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'not_implemented' }), { status: 501 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

function mockFetchWithBreaches(): void {
  // 同 mockFetch，但 generate 返回带 breaches 的字段（来自 422 响应）。
  // 这里走「成功但 store 已注入 breaches」的分支：先 mock fetch，然后通过 store action 注入。
  mockFetch();
}

beforeEach(() => {
  useScriptStore.getState().resetAll();
});

afterEach(() => {
  cleanup();
});

describe('ScriptEditor smoke (task 10)', () => {
  it('renders 5 SentenceCards with SourceLinkBadge, lets doctor edit + approve', async () => {
    mockFetch();

    render(
      <MemoryRouter initialEntries={['/drug']}>
        <App />
      </MemoryRouter>,
    );

    // 选药
    expect(await screen.findByText('Lecanemab (Leqembi)')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Lecanemab (Leqembi)'));

    // 患者画像 → 编辑器
    await waitFor(() => {
      expect(screen.getByText(/使用本地 Ollama 草稿/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('MMSE 评分'), { target: { value: '22' } });
    fireEvent.click(screen.getByLabelText('医患共同决策'));
    fireEvent.click(screen.getByLabelText('限制性覆盖'));
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));

    // 等待进入编辑器
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /脚手架编辑/ })).toBeInTheDocument();
    });

    // 5 段 SentenceCard
    const cards = document.querySelectorAll('article.sentence-card');
    expect(cards).toHaveLength(5);

    // 每句 SourceLinkBadge 渲染为 <a>
    const badges = document.querySelectorAll('.source-badge');
    expect(badges).toHaveLength(5);

    // cms_status 字段的 SourceLinkBadge 应指向 cms_ncd_url
    const cmsBadge = Array.from(badges).find((b) =>
      b.getAttribute('aria-label')?.includes('CMS'),
    );
    expect(cmsBadge).toBeDefined();
    expect((cmsBadge as HTMLAnchorElement).getAttribute('href')).toBe(
      'https://www.cms.gov/medicare-coverage-database/view/ncd.aspx?NCDId=375',
    );
    expect((cmsBadge as HTMLAnchorElement).getAttribute('target')).toBe('_blank');

    // drug_name 字段的 SourceLinkBadge 应指向 fda_label_url
    const fdaBadge = Array.from(badges).find((b) =>
      b.getAttribute('aria-label')?.includes('药名'),
    );
    expect((fdaBadge as HTMLAnchorElement).getAttribute('href')).toBe(
      'https://www.accessdata.fda.gov/drugsatfda_docs/label/2023/lecanemab.pdf',
    );

    // fallback 黄条
    expect(screen.getByText(/本次未走 LLM 草稿/)).toBeInTheDocument();

    // 修改第 1 句
    const textareas = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
    const firstTextarea = textareas.find((t) =>
      t.getAttribute('aria-label')?.includes('医生修改'),
    );
    expect(firstTextarea).toBeDefined();
    fireEvent.change(firstTextarea as HTMLTextAreaElement, {
      target: { value: '医生修改后的开场白' },
    });

    // 修改痕迹行
    await waitFor(() => {
      expect(screen.getByText(/修改痕迹：/)).toBeInTheDocument();
    });
    const trace = screen.getByText(/修改痕迹：/).parentElement;
    expect(within(trace as HTMLElement).getByText('opening 原文')).toBeInTheDocument();
    expect(within(trace as HTMLElement).getByText('医生修改后的开场白')).toBeInTheDocument();

    // store.doctor_edits 写入
    const state = useScriptStore.getState();
    expect(state.doctor_edits['opening#1']).toBe('医生修改后的开场白');

    // 勾选 5 句（SentenceCard 的 checkbox aria-label 为「勾选 ① 开场 已阅读」等）
    const checkboxes = screen
      .getAllByRole('checkbox')
      .filter((c) => c.getAttribute('aria-label')?.includes('勾选') && c.getAttribute('aria-label')?.includes('已阅读'));
    expect(checkboxes).toHaveLength(5);
    for (const cb of checkboxes) {
      fireEvent.click(cb);
    }

    const state2 = useScriptStore.getState();
    expect(state2.doctor_approvals['opening#1']).toBe(true);
    expect(state2.doctor_approvals['closing#5']).toBe(true);
    // 等待 ScriptEditor 重新渲染，反映已勾选计数
    await waitFor(() => {
      const subtitles = Array.from(document.querySelectorAll('.page-subtitle'));
      const approvalSubtitle = subtitles.find((el) => /已勾选/.test(el.textContent ?? ''));
      expect(approvalSubtitle?.textContent ?? '').toMatch(/已勾选.*5.*\/.*5.*句/);
    });

    // 无「一键签字」按钮
    expect(screen.queryByRole('button', { name: /一键签字|一键签署|sign all/i })).toBeNull();

    // LLM banner 显示 fallback
    expect(screen.getByText(/本次未走 LLM 草稿/)).toBeInTheDocument();
  });

  it('shows BoundaryWarning when boundary_breaches is non-empty', async () => {
    mockFetchWithBreaches();

    render(
      <MemoryRouter initialEntries={['/drug']}>
        <App />
      </MemoryRouter>,
    );

    // 走完选药 → 患者画像 → 生成
    expect(await screen.findByText('Lecanemab (Leqembi)')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Lecanemab (Leqembi)'));
    await waitFor(() => {
      expect(screen.getByText(/使用本地 Ollama 草稿/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('MMSE 评分'), { target: { value: '22' } });
    fireEvent.click(screen.getByLabelText('医患共同决策'));
    fireEvent.click(screen.getByLabelText('限制性覆盖'));
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /脚手架编辑/ })).toBeInTheDocument();
    });

    // 初始无 breaches → BoundaryWarning 不应渲染
    expect(screen.queryByRole('alert', { name: '边界守护拦截事件' })).toBeNull();

    // 手动注入 breaches（模拟 422 路径）
    const fakeBreach = {
      type: 'no_treatment_advice' as const,
      rule_intent: '不得输出诊疗建议',
      sentence_id: 'opening#1',
      step_id: 'opening' as const,
      order: 1,
      matched: '建议尝试',
      pattern_index: 0,
    };
    useScriptStore.getState().failGeneration('boundary_breach', [fakeBreach]);

    // 重新渲染：因为 failGeneration 会清空 sentences，所以注入后需要手动恢复 sentences
    // （这里直接验证 failGeneration 路径的 store 行为）
    const state = useScriptStore.getState();
    expect(state.boundary_breaches).toHaveLength(1);

    // 用 setDrug + succeedGeneration 重新填充 sentences（带 breaches）
    useScriptStore.setState({
      sentences: [
        {
          step_id: 'opening',
          order: 1,
          dept_variant: 'memory_clinic',
          text: '建议尝试 Lecanemab',
          source_id: 'drug_name',
          source_field: 'drug_name',
          fallback_used: true,
        },
        {
          step_id: 'mechanism',
          order: 2,
          dept_variant: 'memory_clinic',
          text: 'mechanism 原文',
          source_id: 'mri_monitoring',
          source_field: 'mri_monitoring',
          fallback_used: true,
        },
        {
          step_id: 'coverage',
          order: 3,
          dept_variant: 'memory_clinic',
          text: 'coverage 原文',
          source_id: 'cms_status',
          source_field: 'cms_status',
          fallback_used: true,
        },
        {
          step_id: 'monitoring',
          order: 4,
          dept_variant: 'memory_clinic',
          text: 'monitoring 原文',
          source_id: 'mri_monitoring',
          source_field: 'mri_monitoring',
          fallback_used: true,
        },
        {
          step_id: 'closing',
          order: 5,
          dept_variant: 'memory_clinic',
          text: 'closing 原文',
          source_id: 'disclaimer',
          source_field: 'disclaimer',
          fallback_used: true,
        },
      ],
      generation_status: 'error',
      boundary_breaches: [fakeBreach],
    });

    cleanup();
    render(
      <MemoryRouter initialEntries={['/editor']}>
        <App />
      </MemoryRouter>,
    );

    // BoundaryWarning 应渲染
    await waitFor(() => {
      expect(screen.getByRole('alert', { name: '边界守护拦截事件' })).toBeInTheDocument();
    });
    expect(screen.getByText(/边界守护已拦截 1 处/)).toBeInTheDocument();

    // 对应 SentenceCard 显示 is-breach
    const breachCard = document.querySelector('article.sentence-card.is-breach');
    expect(breachCard).not.toBeNull();
    expect(within(breachCard as HTMLElement).getByText(/本句被边界守护拦截/)).toBeInTheDocument();
    // 「建议尝试」同时出现在句子原文与边界命中详情；用 breach 容器 scope 排除正文
    const breachDetail = breachCard!.querySelector('.sentence-card-breach');
    expect(breachDetail).not.toBeNull();
    expect(within(breachDetail as HTMLElement).getByText(/建议尝试/)).toBeInTheDocument();
  });

  it('shows empty editor state when no sentences exist', () => {
    render(
      <MemoryRouter initialEntries={['/editor']}>
        <App />
      </MemoryRouter>,
    );

    // 应引导回 /patient
    expect(screen.getByText(/暂无可编辑的脚手架/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /去生成/ })).toBeInTheDocument();
  });
});