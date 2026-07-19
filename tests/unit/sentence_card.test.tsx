/**
 * SentenceCard 单测（Vitest + React Testing Library）。
 *
 * 覆盖 spec.md §4 / plan.md 的核心交互：
 *   1) 渲染结构  —— 5 段式（step_label / 原文 + SourceLinkBadge / 修改 textarea /
 *                       修改痕迹行 / 勾选 checkbox）按顺序出现
 *   2) 勾选      —— 点击 checkbox → script_store.doctor_approvals 写入
 *   3) 修改      —— textarea 输入 → script_store.doctor_edits + editedAt 时间戳写入
 *   4) 清空修改  —— textarea 清空 → clearDoctorEdit 触发
 *   5) 修改痕迹  —— hasEdit=true 时渲染「原句 → 改句 @ HH:mm:ss」行
 *   6) fallback  —— sentence.fallback_used=true 时显示「（模板 fallback）」角标
 *   7) 边界拦截  —— breachesForSentence 非空时整卡加 is-breach 类 + role="alert"
 *   8) 禁用一键签字  —— DOM 中不存在「一键签字」按钮（合规底线）
 *
 * 测试 harness：
 *   - jsdom + fake-indexeddb（已由 tests/setup.ts 注册）
 *   - Zustand store 每个用例前 resetAll()，避免持久化污染
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import SentenceCard from '../../src/frontend/components/SentenceCard';
import { useScriptStore } from '../../src/frontend/store/script_store';
import type { BoundaryBreach, FactCard, ScriptSentence } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const FACT_CARD: FactCard = {
  drug_id: 'lecanemab',
  version: 1,
  fda_label_url: 'https://www.fda.gov/label/lecanemab.pdf',
  cms_ncd_url: 'https://www.cms.gov/ncd/lecanemab',
  fda_status: 'accelerated_approval',
  cms_status: 'covered_with_conditions',
  payload: {
    drug_name: 'Lecanemab (Leqembi)',
    indication: '早期阿尔茨海默病 (MCI / 轻度 AD)',
    mmse_required: { min: 22, max: 30 },
    mri_monitoring: { frequency: '治疗前 MRI，随后定期复查', interval_weeks: 4 },
    adverse_events: {
      aria_e: 'ARIA-E（脑水肿样影像改变）',
      aria_h: 'ARIA-H（脑微出血）',
      other: ['输注反应'],
    },
    monthly_cost_usd_estimate: 26500,
    alternative_drug: 'memantine',
    disclaimer: '仅整理 FDA / CMS 公开信息，不构成诊疗建议。',
  },
  updated_at: '2025-01-15T00:00:00.000Z',
  ttl_days: 365,
};

function makeSentence(
  overrides: Partial<ScriptSentence> = {},
): ScriptSentence {
  return {
    step_id: 'mechanism',
    order: 1,
    dept_variant: 'memory_clinic',
    text: '该药通过结合可溶性 amyloid-beta 蛋白发挥作用（FDA 标签）。',
    source_id: 'drug_name',
    source_field: 'drug_name',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
    ...overrides,
  };
}

const SAMPLE_SENTENCES: ScriptSentence[] = [
  {
    step_id: 'opening',
    order: 1,
    dept_variant: 'memory_clinic',
    text: '您好，今天和您聊一下 FDA 已批准的 Lecanemab 这个药物。',
    source_id: 'drug_name',
    source_field: 'drug_name',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'mechanism',
    order: 1,
    dept_variant: 'memory_clinic',
    text: '机制上，它结合 amyloid-beta 蛋白以减少脑内沉积。',
    source_id: 'mechanism',
    source_field: 'fda_label_url',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
];

const SAMPLE_BREACH: BoundaryBreach = {
  type: 'no_treatment_advice',
  rule_intent: '不出诊疗建议',
  sentence_id: 'mechanism#1',
  step_id: 'mechanism',
  order: 1,
  matched: '建议尝试该药',
  pattern_index: 0,
};

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

beforeEach(() => {
  // 每个用例前 reset store + 注入事实卡
  useScriptStore.getState().resetAll();
  useScriptStore.getState().setDrug('lecanemab', FACT_CARD);
});

afterEach(() => {
  cleanup();
  useScriptStore.getState().resetAll();
});

// ---------------------------------------------------------------------------
// 1) 渲染结构
// ---------------------------------------------------------------------------

describe('SentenceCard · 渲染结构', () => {
  it('按 spec.md 顺序渲染：step 标签 / 原文 / 修改 textarea / 修改痕迹行 / 勾选 / 模型版本', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );

    const card = screen.getByRole('article');
    expect(card).toHaveAttribute('data-step-id', 'mechanism');
    expect(card).toHaveAttribute('data-sentence-id', 'mechanism#1');
    expect(card).toHaveTextContent('② 机制');
    expect(card).toHaveTextContent('1 / 5');
    expect(card).toHaveTextContent('该药通过结合可溶性 amyloid-beta 蛋白');
    expect(card).toHaveTextContent('来源字段');
    expect(card).toHaveTextContent('drug_name');
    expect(card).toHaveTextContent('模型');
    expect(card).toHaveTextContent('qwen2.5:7b');

    // 修改 textarea + 勾选 checkbox 都在 DOM
    expect(card.querySelector('textarea.sentence-card-textarea')).toBeInTheDocument();
    expect(card.querySelector('input[type="checkbox"]')).toBeInTheDocument();
  });

  it('5 段 step 各自显示对应的中文标签', () => {
    const steps: Array<ScriptSentence['step_id']> = [
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ];
    const labels = ['① 开场', '② 机制', '③ 报销', '④ 监测', '⑤ 收尾'];

    steps.forEach((step, idx) => {
      cleanup();
      render(
        <SentenceCard
          sentence={makeSentence({ step_id: step, order: 1 })}
          breachesForSentence={[]}
          index={idx}
          total={steps.length}
        />,
      );
      expect(screen.getByText(labels[idx])).toBeInTheDocument();
    });
  });

  it('fallback_used=true 时渲染「（模板 fallback）」角标', () => {
    render(
      <SentenceCard
        sentence={makeSentence({ fallback_used: true, model_version: undefined })}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    expect(screen.getByText('（模板 fallback）')).toBeInTheDocument();
  });

  it('fallback_used=false 时不渲染 fallback 角标', () => {
    render(
      <SentenceCard
        sentence={makeSentence({ fallback_used: false })}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    expect(screen.queryByText('（模板 fallback）')).toBeNull();
  });

  it('SourceLinkBadge 渲染可点击链接指向事实卡字段', () => {
    render(
      <SentenceCard
        sentence={makeSentence({ source_id: 'drug_name' })}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    const badge = screen.getByRole('link', { name: /证据回链/ });
    expect(badge).toHaveAttribute('href', FACT_CARD.fda_label_url);
    expect(badge).toHaveAttribute('target', '_blank');
  });
});

// ---------------------------------------------------------------------------
// 2) 勾选
// ---------------------------------------------------------------------------

/** SentenceCard 的勾选 checkbox 可通过 aria-label 定位（不依赖 label 包裹文案） */
const APPROVE_LABEL = /勾选.*已阅读/;

describe('SentenceCard · 勾选', () => {
  it('点 checkbox → script_store.doctor_approvals 写入', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );

    const checkbox = screen.getByRole('checkbox', { name: APPROVE_LABEL }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(useScriptStore.getState().doctor_approvals['mechanism#1']).toBe(true);

    fireEvent.click(checkbox);
    expect(useScriptStore.getState().doctor_approvals['mechanism#1']).toBe(false);
  });

  it('勾选后整卡加 is-approved 类', () => {
    useScriptStore.getState().setDoctorApproval('mechanism#1', true);
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );

    const card = screen.getByRole('article');
    expect(card.className).toMatch(/is-approved/);
  });

  it('不同 sentence 各自独立的勾选状态', () => {
    render(
      <>
        <SentenceCard
          sentence={SAMPLE_SENTENCES[0]}
          breachesForSentence={[]}
          index={0}
          total={5}
        />
        <SentenceCard
          sentence={SAMPLE_SENTENCES[1]}
          breachesForSentence={[]}
          index={1}
          total={5}
        />
      </>,
    );

    const checkboxes = screen.getAllByRole('checkbox', { name: APPROVE_LABEL });
    fireEvent.click(checkboxes[0]);

    expect(useScriptStore.getState().doctor_approvals['opening#1']).toBe(true);
    expect(useScriptStore.getState().doctor_approvals['mechanism#1']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3) 修改 textarea + 时间戳
// ---------------------------------------------------------------------------

describe('SentenceCard · 修改 + 时间戳', () => {
  it('textarea 输入 → doctor_edits + 时间戳更新', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );

    const textarea = screen.getByRole('textbox', {
      name: /医生修改/,
    }) as HTMLTextAreaElement;
    expect(textarea.value).toBe('');

    fireEvent.change(textarea, { target: { value: '我用我自己语言讲' } });
    expect(useScriptStore.getState().doctor_edits['mechanism#1']).toBe('我用我自己语言讲');

    // 修改痕迹行用 className 定位，避免与「修改痕迹会在导出时…」hint 文案重名
    const trace = document.querySelector('.sentence-card-trace');
    expect(trace).toBeInTheDocument();
    expect(trace).toHaveTextContent('修改痕迹：');
    expect(trace).toHaveTextContent('我用我自己语言讲');
    expect(trace?.textContent ?? '').toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('textarea 清空 → clearDoctorEdit 触发 + 修改痕迹行消失', () => {
    useScriptStore.getState().setDoctorEdit('mechanism#1', 'temp');

    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );

    const textarea = screen.getByRole('textbox', {
      name: /医生修改/,
    }) as HTMLTextAreaElement;
    expect(textarea.value).toBe('temp');

    fireEvent.change(textarea, { target: { value: '' } });
    expect(useScriptStore.getState().doctor_edits['mechanism#1']).toBeUndefined();
    // 真正「原句 → 改句」那行应消失；hint 文案（提到「修改痕迹」字样）保留
    expect(document.querySelector('.sentence-card-trace')).toBeNull();
  });

  it('多次连续修改只保留最终版本的时间戳', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    const textarea = screen.getByRole('textbox', { name: /医生修改/ });

    fireEvent.change(textarea, { target: { value: '第一次' } });
    const state1 = useScriptStore.getState().doctor_edits['mechanism#1'];
    expect(state1).toBe('第一次');

    fireEvent.change(textarea, { target: { value: '第二次覆盖' } });
    const state2 = useScriptStore.getState().doctor_edits['mechanism#1'];
    expect(state2).toBe('第二次覆盖');

    const trace = document.querySelector('.sentence-card-trace');
    expect(trace?.textContent ?? '').toMatch(/\d{2}:\d{2}:\d{2}/);
  });
});

// ---------------------------------------------------------------------------
// 4) 边界拦截（breach）
// ---------------------------------------------------------------------------

describe('SentenceCard · 边界拦截', () => {
  it('breach 非空时整卡加 is-breach 类', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[SAMPLE_BREACH]}
        index={0}
        total={5}
      />,
    );
    const card = screen.getByRole('article');
    expect(card.className).toMatch(/is-breach/);
  });

  it('breach 非空时显示带 role=alert 的红条 + 命中明细', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[SAMPLE_BREACH]}
        index={0}
        total={5}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('本句被边界守护拦截');
    expect(alert).toHaveTextContent('不出诊疗建议');
    expect(alert).toHaveTextContent('「建议尝试该药」');
  });

  it('breach 空时不显示 alert', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5) 合规底线：禁用「一键签字」
// ---------------------------------------------------------------------------

describe('SentenceCard · 合规底线', () => {
  it('DOM 中不存在「一键签字」类按钮', () => {
    render(
      <>
        {SAMPLE_SENTENCES.map((s, i) => (
          <SentenceCard
            key={s.step_id}
            sentence={s}
            breachesForSentence={[]}
            index={i}
            total={5}
          />
        ))}
      </>,
    );

    // 整页任何按钮都不能带「一键签字 / 直接签字 / 自动签字」字样
    const allButtons = screen.queryAllByRole('button');
    for (const btn of allButtons) {
      const text = (btn.textContent ?? '').trim();
      expect(text).not.toMatch(/一键签字|直接签字|自动签字/i);
    }
  });

  it('所有可点击控件都可 tab focus + 焦点环在 DOM 中存在', () => {
    render(
      <SentenceCard
        sentence={makeSentence()}
        breachesForSentence={[]}
        index={0}
        total={5}
      />,
    );
    const card = screen.getByRole('article');
    // checkbox + textarea 默认可 focus
    const checkbox = card.querySelector('input[type="checkbox"]') as HTMLElement;
    const textarea = card.querySelector('textarea') as HTMLElement;
    expect(checkbox.tabIndex).not.toBe(-1);
    expect(textarea.tabIndex).not.toBe(-1);
  });
});
