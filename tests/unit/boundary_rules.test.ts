import { describe, expect, it } from 'vitest';

import { BOUNDARY_RULES } from '../../config/rules.js';

const casesByRule = {
  no_treatment_advice: [
    '建议您尝试该药。',
    '建议患者服用该药。',
    '推荐使用该药。',
    '推荐使用剂量如下。',
    '该药对你有效。',
    '应该服用该药。',
    '请参考用法用量。',
    '请说明服药方法。',
    'You should take this medicine.',
    'I recommend using this medicine.',
    'The recommended dose is shown below.',
    'The medicine is effective for you.',
  ],
  no_dosage: [
    '每次 10 mg。',
    '每次 2 g。',
    '剂量为 0.5 ml。',
    '每次 200 mcg。',
    '注射 10 单位。',
    '注射 10 IU。',
    '每日 2 次。',
    '服用 2 次/日。',
    '服用 2 次/d。',
    '按 0.2 mg/kg 给药。',
    '按 0.3 mg/m² 给药。',
    'Take 10 mg PO.',
  ],
  no_doctor_judgment: [
    '我作为医生认为可以开始。',
    '医生认为该方案适合。',
    '我的判断是应继续。',
    'I recommend this option.',
    'I prescribe this treatment.',
    'My diagnosis is confirmed.',
  ],
} as const;

describe('BOUNDARY_RULES', () => {
  it.each(Object.entries(casesByRule).flatMap(([type, samples]) =>
    samples.map((sample) => ({ sample, type })),
  ))('$type 命中：$sample', ({ sample, type }) => {
    const rule = BOUNDARY_RULES.find((candidate) => candidate.type === type);

    expect(rule, `缺少规则 ${type}`).toBeDefined();
    expect(rule!.patterns.some((pattern) => pattern.test(sample))).toBe(true);
  });

  it.each([
    '建议您关注 MRI 监测频率。',
    '请与医生讨论公开标签中的风险信息。',
    '费用估算为每月若干，具体以结算清单为准。',
    'This card explains monitoring requirements.',
  ])('不误拦合规说明：%s', (sample) => {
    const matches = BOUNDARY_RULES.flatMap((rule) =>
      rule.patterns.filter((pattern) => pattern.test(sample)),
    );

    expect(matches).toHaveLength(0);
  });
});
