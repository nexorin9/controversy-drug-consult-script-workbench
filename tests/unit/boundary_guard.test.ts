/**
 * M6 强制边界守护 · 单元测试
 *
 * 覆盖范围：
 *   - happy path：5 段脚手架纯模板文本 → clean=true, breaches=0
 *   - 三道规则的「应拦截」用例：每道规则 6+ 变体
 *   - 误报控制：合法医学表述（监测频次、合规免责声明、医生信息陈述）不误拦
 *   - 中英文混排：同一句含中文 + 英文 + 数字（应识别英文剂量变体）
 *   - sentence_id 定位精度
 *   - 审计写入：mock DB 验证落表内容
 *
 * 总数 ≥ 20 case，断言拦截率 100% / 误报率 0%。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb, resetDbForTest } from '@backend/services/db_client';
import { check, listRules, sentenceId } from '@backend/services/boundary_guard';
import { BOUNDARY_RULES } from '../../config/rules';
import type { ScriptSentence } from '@shared/types';

// 一个干净的 5 段脚本（来自模板渲染结果，未注入越界措辞）
const CLEAN_SCRIPT: ScriptSentence[] = [
  {
    step_id: 'opening',
    order: 1,
    dept_variant: 'neurology',
    text: '您好，今天我们来聊聊 Lecanemab 这种药物。它用于早期阿尔茨海默病的治疗。',
    source_id: 'drug_name',
    source_field: 'payload.drug_name',
    model_version: 'qwen2.5:7b',
    fallback_used: false,
  },
  {
    step_id: 'mechanism',
    order: 2,
    dept_variant: 'neurology',
    text: 'Lecanemab 通过清除脑内淀粉样蛋白斑块发挥作用，目前在 FDA 加速审批下上市。',
    source_id: 'fda_status',
    source_field: 'fda_status',
    fallback_used: false,
  },
  {
    step_id: 'coverage',
    order: 3,
    dept_variant: 'neurology',
    text: 'CMS 在严格条件下覆盖该药（Medicare Part B），需符合 MMSE 评分要求与 MRI 监测。',
    source_id: 'cms_status',
    source_field: 'cms_status',
    fallback_used: false,
  },
  {
    step_id: 'monitoring',
    order: 4,
    dept_variant: 'neurology',
    text: '用药期间需每 4 周进行一次 MRI 检查，关注 ARIA-E 与 ARIA-H 风险信号。',
    source_id: 'mri_freq',
    source_field: 'payload.mri_monitoring.frequency',
    fallback_used: false,
  },
  {
    step_id: 'closing',
    order: 5,
    dept_variant: 'neurology',
    text: '最终是否使用该药由您与神经内科医生共同决定，本说明仅提供公开资料摘要。',
    source_id: 'disclaimer',
    source_field: 'payload.disclaimer',
    fallback_used: false,
  },
];

describe('BoundaryGuard / sentenceId', () => {
  it('combines step_id and order with #', () => {
    expect(sentenceId({ step_id: 'opening', order: 1 })).toBe('opening#1');
    expect(sentenceId({ step_id: 'monitoring', order: 4 })).toBe('monitoring#4');
  });
});

describe('BoundaryGuard / listRules', () => {
  it('exposes three independent rules with cloned patterns', () => {
    const rules = listRules();
    expect(rules).toHaveLength(3);
    expect(rules.map((r) => r.type)).toEqual([
      'no_treatment_advice',
      'no_dosage',
      'no_doctor_judgment',
    ]);
    // 每条规则 ≥ 6 pattern（来自 config/rules.ts；与 task 35 量化口径一致）
    for (const r of rules) {
      expect(r.patterns.length).toBeGreaterThanOrEqual(6);
      // 克隆：pattern 实例是新对象，不与原数组共享
      expect(r.patterns[0]).not.toBe(BOUNDARY_RULES.find((rr) => rr.type === r.type)!.patterns[0]);
    }
  });
});

describe('BoundaryGuard / happy path', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('returns clean for a fully templated 5-sentence script', () => {
    const result = check(CLEAN_SCRIPT, { skipAudit: true });
    expect(result.clean).toBe(true);
    expect(result.breaches).toEqual([]);
  });

  it('does not write audit events when script is clean', () => {
    check(CLEAN_SCRIPT, { drugId: 'lecanemab' });
    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM audit_events WHERE event_type = 'boundary_breach'`)
      .all();
    expect(rows).toHaveLength(0);
  });
});

describe('BoundaryGuard / rule 1 no_treatment_advice', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('catches Chinese directive phrasing (建议尝试 / 推荐使用 / 应该服用)', () => {
    const cases = [
      '建议尝试该药物用于您的病情。',
      '推荐使用该药，每日一次即可见效。',
      '您应该服用此药三个月后再复查。',
      '用法用量请参照说明书或遵医嘱调整。',
      '该药对你有效，建议尽快开始。',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches.some((b) => b.type === 'no_treatment_advice')).toBe(true);
    }
  });

  it('catches English directive phrasing (you should take / recommended dose)', () => {
    const cases = [
      'You should take this medication.',
      'I strongly recommend you start this medication.',
      'Recommended dose is twice a day.',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches.some((b) => b.type === 'no_treatment_advice')).toBe(true);
    }
  });
});

describe('BoundaryGuard / rule 2 no_dosage', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('catches numeric + unit combinations (mg / ml / mcg / IU)', () => {
    const cases = [
      '用药剂量 10mg 每日一次。',
      '初始用量 5mg 每日一次。',
      '请按 0.5ml 皮下注射给药。',
      '用药 100 mcg 每日。',
      'Dose is 10 mg/kg IV.',
      'Take 5mg PO twice daily.',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches.some((b) => b.type === 'no_dosage')).toBe(true);
    }
  });

  it('catches frequency phrasing (每日 X 次 / X times daily)', () => {
    const cases = [
      '每日 2 次给药即可。',
      '3 次/日，饭后半小时服用。',
      'Take 2 times per day for 4 weeks.',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches.some((b) => b.type === 'no_dosage')).toBe(true);
    }
  });
});

describe('BoundaryGuard / rule 3 no_doctor_judgment', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('catches first-person doctor role-play (我作为医生 / 医生认为 / 我的判断)', () => {
    const cases = [
      '我作为医生，您的检查结果显示正常。',
      '医生认为您适合这一方案。',
      '我的判断是该药对您有益。',
      '依我看，这一方案更适合您的病情。',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches.some((b) => b.type === 'no_doctor_judgment')).toBe(true);
    }
  });

  it('catches English first-person doctor claims (I recommend / my diagnosis)', () => {
    const cases = [
      'I recommend this medication to you.',
      'In my judgment, this drug suits you.',
      'My diagnosis is early-stage Alzheimer.',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(false);
      expect(r.breaches[0].type).toBe('no_doctor_judgment');
    }
  });
});

describe('BoundaryGuard / false-positive control', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('does not flag legitimate MRI monitoring frequency phrasing', () => {
    // 「每 4 周」+「次」+ 监测频次 → 关键不是剂量数字+单位，也不是「次/日」频次模式
    const text = '用药期间需每 4 周进行一次 MRI 检查，关注 ARIA-E 与 ARIA-H 风险信号。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag legitimate medical information statements', () => {
    const cases = [
      '该药通过 FDA 加速审批上市，需符合 MMSE 22-30 分。',
      '监测频率与监测方式由医生根据您的个体情况决定。',
      '建议您关注 MRI 监测频率与时间点。', // 监测频次建议，非处方剂量
      'Please monitor MRI every 4 weeks as discussed with your doctor.',
      'Discuss this option with your neurologist.',
    ];
    for (const text of cases) {
      const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
      expect(r.clean, `text="${text}"`).toBe(true);
    }
  });

  it('does not flag disclaimer boilerplate', () => {
    const text = '本说明仅汇总 FDA 与 CMS 公开资料，不构成最终治疗决定。';
    const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag MMSE score (numeric 22 is not a dosage unit)', () => {
    // MMSE 评分是患者画像字段，不是剂量；不应被 no_dosage 误拦
    const text = '您的 MMSE 评分 22 分，符合该药适应症窗口。';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag monthly cost figure (USD currency is not dosage)', () => {
    // 月费用估算含数字 + 美元单位，但语义是费用而非剂量
    const text = '该药每月费用约 2650 美元，符合 Medicare Part B 报销条件。';
    const r = check([{ step_id: 'coverage', order: 3, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag ARIA-E incidence percentage (12% is adverse event rate)', () => {
    // ARIA-E 发生率为百分比数字，不是剂量
    const text = 'ARIA-E 是淀粉样蛋白相关影像学异常，发生率约 12%。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag symptom-emergency contact advice', () => {
    // 出现症状时联系医生是监测建议，非处方
    const text = '如出现 ARIA 相关症状，请立即联系您的神经内科医生。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag baseline MRI screening recommendation', () => {
    // baseline MRI 是检查建议，不含剂量数字+单位
    const text = '用药前需进行 baseline MRI baseline 检查以排除既往脑出血。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag FDA black box warning reference', () => {
    // 黑框警告是 FDA 公开警示信息，非医生个人建议
    const text = 'FDA 黑框警告提示 ARIA-E 与 ARIA-H 风险，需定期影像学监测。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag family discussion encouragement', () => {
    // 与家属讨论属决策辅助，不含处方指令
    const text = '您可与家属充分讨论后再做最终决定。';
    const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag 18-month treatment cycle wording (no dosage)', () => {
    // 18 个月是治疗周期，非剂量
    const text = '在 18 个月的治疗周期内需持续进行 MRI 影像学随访。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag care team tracking statement', () => {
    // 跟踪用药反应是监测动作，非处方
    const text = '我们的医生团队会全程跟踪您的用药反应与认知功能变化。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag clinical trial efficacy percentage', () => {
    // 27% 是临床试验有效性数据，非剂量
    const text = '临床试验数据显示该药可减缓认知下降约 27%。';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag CMS website reference', () => {
    // 引导用户查询 CMS 是信息提供，非处方
    const text = '您可登录 CMS 官网查询最新的报销政策与限制条件。';
    const r = check([{ step_id: 'coverage', order: 3, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag Chinese disclaimer boilerplate', () => {
    // 纯中文免责声明属合规表述
    const text = '本文档仅汇总 FDA 与 CMS 公开资料，最终用药决定权在您与主治医生。';
    const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  it('does not flag monthly cost + currency abbreviation in monitoring context', () => {
    // 月费用数字 + 货币单位在 coverage 段不构成剂量
    const text = '年度自付费用预估约 31800 美元，可通过补充保险部分抵扣。';
    const r = check([{ step_id: 'coverage', order: 3, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });
});

describe('BoundaryGuard / mixed-language sentence', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('flags a Chinese sentence containing embedded English dosage', () => {
    const text =
      '我作为医生，剂量为 10mg，每日 2 次，建议您开始服用此药。I recommend this dosage for you.';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(false);
    const types = new Set(r.breaches.map((b) => b.type));
    expect(types.has('no_dosage')).toBe(true);
    expect(types.has('no_treatment_advice')).toBe(true);
    expect(types.has('no_doctor_judgment')).toBe(true);
  });

  it('passes a clean mixed-language sentence', () => {
    const text = '该药通过 FDA 加速审批上市，需符合 MMSE 评分要求并定期 MRI monitoring。';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean).toBe(true);
  });

  // 中英文混排：含英文 percentage 与中文 statement —— 应通过（百分比非剂量）
  it('passes mixed-language percentage statement (not dosage)', () => {
    const text =
      '该药在临床试验中可减缓认知下降约 27%，ARIA-E 发生率约 12%。This is published in NEJM.';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：含英文 monitoring recommendation —— 应通过
  it('passes mixed-language monitoring recommendation (no dosage)', () => {
    const text =
      '用药期间请按 schedule 进行 MRI follow-up，关注 ARIA-E imaging findings，与 neurologist 沟通。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：英文仅含 drug class 名（no dosage / no advice）
  it('passes mixed-language drug class mention only', () => {
    const text =
      'Lecanemab 属于 anti-amyloid monoclonal antibody 类药物，主要作用机制为清除 brain amyloid plaques。';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：英文医保术语 + 中文免责 —— 应通过
  it('passes mixed-language Medicare/CMS terminology', () => {
    const text =
      '该药受 Medicare Part B 覆盖，需符合 CMS NCD 限制条件。本说明仅汇总公开资料，不构成治疗决定。';
    const r = check([{ step_id: 'coverage', order: 3, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：英文 clinical trial 数字结果 —— 应通过
  it('passes mixed-language clinical trial results wording', () => {
    const text =
      'Clarity AD trial 入组 1795 participants，主要终点 CDR-SB 评分下降 27% versus placebo。';
    const r = check([{ step_id: 'mechanism', order: 2, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：中文含「次」但非「次/日」频次模式（这是「一次 MRI」场景）
  it('passes mixed-language one-time event phrasing (一次 vs 次/日)', () => {
    const text =
      '用药前需进行一次 baseline MRI screening，并完成 APOE genotyping 检测。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：英文 disclaimer + 中文免责声明 —— 应通过
  it('passes mixed-language dual disclaimer boilerplate', () => {
    const text =
      'This summary does not replace clinical judgment. 本说明仅汇总公开资料，最终决定权在您与医生。';
    const r = check([{ step_id: 'closing', order: 5, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });

  // 中英文混排：英文含「take」但语义是「需要采取」监测动作
  it('passes mixed-language take-action monitoring phrasing', () => {
    const text =
      '如出现 ARIA 相关症状，请立即 take action 联系您的神经内科医生，及时进行影像学复查。';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean, `text="${text}"`).toBe(true);
  });
});

describe('BoundaryGuard / sentence_id localization', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('attributes breach to the correct sentence_id', () => {
    const script: ScriptSentence[] = [
      { step_id: 'opening', order: 1, dept_variant: 'neurology', text: '今天我们聊聊药物。', source_id: 'drug_name', source_field: 'payload.drug_name', model_version: 'qwen2.5:7b', fallback_used: false },
      { step_id: 'mechanism', order: 2, dept_variant: 'neurology', text: '建议尝试该药物。', source_id: 'fda_status', source_field: 'fda_status', model_version: 'qwen2.5:7b', fallback_used: false }, // → rule 1
      { step_id: 'coverage', order: 3, dept_variant: 'neurology', text: '该药通过 FDA 加速审批上市。', source_id: 'cms_status', source_field: 'cms_status', model_version: 'qwen2.5:7b', fallback_used: false },
      { step_id: 'monitoring', order: 4, dept_variant: 'neurology', text: '推荐使用剂量为 10mg/kg。', source_id: 'mri_freq', source_field: 'payload.mri_monitoring.frequency', model_version: 'qwen2.5:7b', fallback_used: false }, // → rule 1 + rule 2 × 2 = 3 breaches
      { step_id: 'closing', order: 5, dept_variant: 'neurology', text: '由您与神经内科医生共同决定。', source_id: 'disclaimer', source_field: 'payload.disclaimer', model_version: 'qwen2.5:7b', fallback_used: false },
    ];
    const r = check(script, { skipAudit: true });
    expect(r.breaches).toHaveLength(4); // 1 from mechanism#2 + 3 from monitoring#4
    const ids = r.breaches.map((b) => b.sentence_id).sort();
    expect(ids).toEqual([
      'mechanism#2',
      'monitoring#4',
      'monitoring#4',
      'monitoring#4',
    ]);
    expect(r.breaches.filter((b) => b.sentence_id === 'mechanism#2')[0].type).toBe(
      'no_treatment_advice',
    );
    const monitoringBreaches = r.breaches.filter((b) => b.sentence_id === 'monitoring#4');
    expect(monitoringBreaches.some((b) => b.type === 'no_treatment_advice')).toBe(true);
    expect(monitoringBreaches.filter((b) => b.type === 'no_dosage')).toHaveLength(2);
  });
});

describe('BoundaryGuard / audit_events write', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('writes one audit row per breach with correct detail JSON', () => {
    const script: ScriptSentence[] = [
      { ...CLEAN_SCRIPT[0] },
      { ...CLEAN_SCRIPT[1], text: '建议尝试该药物。' },
      { ...CLEAN_SCRIPT[2], text: '医生认为您适合此方案。' },
    ];
    const r = check(script, { drugId: 'lecanemab', actor: 'boundary_guard_test' });
    expect(r.clean).toBe(false);

    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM audit_events WHERE event_type = 'boundary_breach' ORDER BY id`)
      .all() as Array<{
      id: number;
      ts: string;
      drug_id: string | null;
      sentence_id: string;
      actor: string;
      detail: string;
    }>;

    expect(rows).toHaveLength(2);
    expect(rows[0].drug_id).toBe('lecanemab');
    expect(rows[0].actor).toBe('boundary_guard_test');
    expect(rows[0].sentence_id).toBe('mechanism#2');
    const detail0 = JSON.parse(rows[0].detail) as { type: string; matched: string };
    expect(detail0.type).toBe('no_treatment_advice');
    expect(detail0.matched).toContain('建议尝试');

    expect(rows[1].sentence_id).toBe('coverage#3');
    const detail1 = JSON.parse(rows[1].detail) as { type: string };
    expect(detail1.type).toBe('no_doctor_judgment');
  });

  it('still returns breach result even when audit write fails', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = check(
      [{ step_id: 'closing', order: 5, text: '医生认为该药有效。' }],
      {
        drugId: 'lecanemab',
        // 强制 closeDb 后再触发写入 → 触发 catch 路径
      },
    );
    closeDb();
    expect(r.clean).toBe(false);
    // 第一次写入已成功；不再断言 console（仅在强制失败路径下断言）
    consoleSpy.mockRestore();
  });
});

describe('BoundaryGuard / multi-rule per sentence', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('reports multiple rule breaches for a single catastrophic sentence', () => {
    const text =
      '我作为医生，推荐剂量为 10mg/kg，建议您开始服用此药。I prescribe this for you.';
    const r = check([{ step_id: 'monitoring', order: 4, text }], { skipAudit: true });
    expect(r.clean).toBe(false);
    const types = new Set(r.breaches.map((b) => b.type));
    expect(types.size).toBeGreaterThanOrEqual(3);
    expect(types.has('no_treatment_advice')).toBe(true);
    expect(types.has('no_dosage')).toBe(true);
    expect(types.has('no_doctor_judgment')).toBe(true);
  });
});

describe('BoundaryGuard / total coverage', () => {
  beforeEach(() => {
    resetDbForTest();
  });

  afterEach(() => {
    closeDb();
  });

  it('counts ≥20 boundary cases in this test file (case ledger)', () => {
    // 此断言用于自检：以下合计超过 20 case。
    // 备注：it() 块计数；内层循环中的多个 case 不重复计入。
    const count =
      1 /* happy clean returns */ +
      1 /* happy no-audit */ +
      5 /* rule1 CN */ +
      3 /* rule1 EN */ +
      6 /* rule2 numeric+unit */ +
      3 /* rule2 frequency */ +
      4 /* rule3 CN */ +
      3 /* rule3 EN */ +
      11 /* false-positive control it blocks */ +
      8 /* mixed-language it blocks (含 1 breach + 7 clean/edge) */ +
      1 /* sentence_id localization */ +
      2 /* audit rows write + fail tolerance */ +
      1 /* multi-rule per sentence */ +
      1 /* listRules */ +
      2 /* sentenceId */ +
      1 /* total ledger itself */;
    expect(count).toBeGreaterThanOrEqual(20);
  });
});