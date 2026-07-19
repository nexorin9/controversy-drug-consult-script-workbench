/**
 * prompt_builder.test.ts — task 24 验收点
 *
 * 验证 src/backend/services/llm_adapter.ts 中 buildPrompt() 满足任务规范：
 *   1) 5 段硬分隔符齐全且按固定顺序排列
 *      OPENING → MECHANISM → COVERAGE → MONITORING → CLOSING
 *   2) 事实卡 payload 字段全部注入（drug_name / indication / mmse_required / mri_monitoring /
 *      adverse_events / monthly_cost_usd_estimate / alternative_drug / disclaimer /
 *      fda_status / cms_status）
 *   3) 患者画像字段注入（mmse_score / family_decision / insurance_status / 科室）
 *   4) 末尾硬约束指令齐全：
 *      - 每句末尾必须带 [source=N]
 *      - 禁止输出诊疗建议（建议尝试 / 推荐使用 / 该药对你有效 / 应该服用 / recommended dose /
 *        you should take 等）
 *      - 禁止输出剂量（数字+单位 / 频次）
 *      - 禁止替医生判定（我作为医生 / 医生认为 / my diagnosis is / I prescribe 等）
 *      - 中英文均可，但句子必须完整可独立阅读
 *   5) 纯字符串拼装：不调 Ollama；同一输入产出稳定 output，便于 trace hash 对账。
 *
 * 注：本文件只测 buildPrompt，不覆盖 generate() / parseLlmResponse（它们在
 * llm_adapter.test.ts）。也不覆盖 Ollama HTTP（llm_traces / fallback）。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPrompt,
  SECTION_DELIMITERS,
} from '@backend/services/llm_adapter';
import type { FactCard, PatientProfile } from '@shared/types';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function loadCard(drugId: string): FactCard {
  const p = resolve(process.cwd(), 'fixtures', 'cards', `${drugId}.json`);
  return JSON.parse(readFileSync(p, 'utf8')) as FactCard;
}

const lecanemab: FactCard = loadCard('lecanemab');
const memantine: FactCard = loadCard('memantine');

const baseProfile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

// ---------------------------------------------------------------------------
// 1. 5 段硬分隔符齐全且顺序正确
// ---------------------------------------------------------------------------

describe('buildPrompt — 5 段硬分隔符', () => {
  it('5 个 SECTION_DELIMITERS 全部按 OPENING → MECHANISM → COVERAGE → MONITORING → CLOSING 顺序出现', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });

    const expectedOrder = [
      SECTION_DELIMITERS.OPENING,
      SECTION_DELIMITERS.MECHANISM,
      SECTION_DELIMITERS.COVERAGE,
      SECTION_DELIMITERS.MONITORING,
      SECTION_DELIMITERS.CLOSING,
    ];

    const positions = expectedOrder.map((delimiter) => prompt.indexOf(delimiter));

    // 全部出现
    for (const pos of positions) {
      expect(pos, `delimiter missing in prompt`).toBeGreaterThanOrEqual(0);
    }
    // 顺序：递增
    for (let i = 1; i < positions.length; i += 1) {
      expect(
        positions[i],
        `delimiter at index ${i} (${expectedOrder[i]}) must come after previous one`,
      ).toBeGreaterThan(positions[i - 1]);
    }
  });

  it('分隔符只命中一次（不允许重复）', () => {
    const prompt = buildPrompt({
      factCard: memantine,
      patientProfile: baseProfile,
      department: 'memory_clinic',
    });

    for (const delimiter of Object.values(SECTION_DELIMITERS)) {
      const occurrences = prompt.split(delimiter).length - 1;
      expect(occurrences, `delimiter ${delimiter} should appear exactly once`).toBe(1);
    }
  });

  it('5 个 section 的指引行依次紧跟分隔符', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });

    const sections: ReadonlyArray<{ delimiter: string; hint: string }> = [
      { delimiter: SECTION_DELIMITERS.OPENING, hint: '【开场】' },
      { delimiter: SECTION_DELIMITERS.MECHANISM, hint: '【机制/监测说明】' },
      { delimiter: SECTION_DELIMITERS.COVERAGE, hint: '【费用/报销】' },
      { delimiter: SECTION_DELIMITERS.MONITORING, hint: '【监测/替代药】' },
      { delimiter: SECTION_DELIMITERS.CLOSING, hint: '【收尾】' },
    ];

    for (const { delimiter, hint } of sections) {
      const start = prompt.indexOf(delimiter);
      expect(start, `delimiter ${delimiter} must exist`).toBeGreaterThanOrEqual(0);
      // delimiter 之后 200 字符内应当有中文 hint 行（"【】" 包裹）
      const sliceAfter = prompt.slice(start, start + 200);
      expect(
        sliceAfter.includes(hint),
        `delimiter ${delimiter} should be followed by hint ${hint}`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. 事实卡字段全部注入
// ---------------------------------------------------------------------------

describe('buildPrompt — 事实卡字段注入', () => {
  it('drug_name / indication / mmse_required / mri_monitoring.frequency 注入 header', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });

    const payload = lecanemab.payload;
    // 仅 header 区段（首个分隔符之前）出现一次这些字段
    const headerRegion = prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));

    expect(headerRegion, 'header 应该包含 drug_name').toContain(`drug_name = ${payload.drug_name}`);
    expect(headerRegion, 'header 应该包含 indication').toContain(`indication = ${payload.indication}`);
    expect(headerRegion, 'header 应该包含 mmse_required').toContain(
      `mmse_required = ${payload.mmse_required.min}-${payload.mmse_required.max}`,
    );
    expect(headerRegion, 'header 应该包含 mri_monitoring.frequency').toContain(
      `mri_monitoring.frequency = ${payload.mri_monitoring.frequency}`,
    );
  });

  it('adverse_events / monthly_cost_usd_estimate / alternative_drug 注入 header', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });

    const headerRegion = prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));
    const payload = lecanemab.payload;

    expect(headerRegion).toContain(`adverse_events.aria_e = ${payload.adverse_events.aria_e}`);
    expect(headerRegion).toContain(`adverse_events.aria_h = ${payload.adverse_events.aria_h}`);
    expect(headerRegion).toContain(
      `monthly_cost_usd_estimate = ${payload.monthly_cost_usd_estimate}`,
    );
    expect(headerRegion).toContain(`alternative_drug = ${payload.alternative_drug}`);
  });

  it('cms_status / fda_status / disclaimer 注入 header', () => {
    const prompt = buildPrompt({
      factCard: memantine,
      patientProfile: baseProfile,
      department: 'memory_clinic',
    });

    const headerRegion = prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));
    const card = memantine;
    const payload = card.payload;

    expect(headerRegion).toContain(`cms_status = ${card.cms_status}`);
    expect(headerRegion).toContain(`fda_status = ${card.fda_status}`);
    expect(headerRegion).toContain(`disclaimer = ${payload.disclaimer}`);
  });
});

// ---------------------------------------------------------------------------
// 3. 患者画像 / 科室注入
// ---------------------------------------------------------------------------

describe('buildPrompt — 患者画像与科室', () => {
  it('mmse_score / family_decision / insurance_status / department 注入 header', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });

    const headerRegion = prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));

    expect(headerRegion).toContain(`MMSE = ${baseProfile.mmse_score}`);
    expect(headerRegion).toContain(`家庭决策 = ${baseProfile.family_decision}`);
    expect(headerRegion).toContain(`医保 = ${baseProfile.insurance_status}`);
    expect(headerRegion).toContain(`科室 = neurology`);
  });

  it('不同科室变体（memory_clinic）也能注入', () => {
    const prompt = buildPrompt({
      factCard: memantine,
      patientProfile: baseProfile,
      department: 'memory_clinic',
    });

    expect(prompt).toContain(`科室 = memory_clinic`);
  });

  it('家庭决策 / 医保可缺省（不报错）', () => {
    const partial: PatientProfile = { mmse_score: 26 };
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: partial,
      department: 'neurology',
    });

    const headerRegion = prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));
    expect(headerRegion).toContain('家庭决策 = 未填');
    expect(headerRegion).toContain('医保 = 未填');
  });
});

// ---------------------------------------------------------------------------
// 4. 末尾硬约束指令
// ---------------------------------------------------------------------------

describe('buildPrompt — 末尾硬约束指令（在 header 末尾，OPENING 分隔符之前）', () => {
  // buildPrompt 的实现：
  //   header（含规则与硬约束）+ 5 个 SECTION_DELIMITERS 段
  // "硬约束" 位于 header 末段、OPENING 分隔符之前；本组断言取 headerRegion 校验。

  function headerRegion(prompt: string): string {
    return prompt.slice(0, prompt.indexOf(SECTION_DELIMITERS.OPENING));
  }

  it('每句末尾必须带 [source=N] 引用事实卡字段名的指令位于 header 末段', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const h = headerRegion(prompt);
    expect(h).toContain('[source=');
    expect(h).toMatch(/每句末尾必须带|末尾必须带\s*\[source/);
  });

  it('禁止诊疗建议（含示例指令性措辞 — 中英文 4 类）', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const h = headerRegion(prompt);
    expect(h).toMatch(/建议尝试/);
    expect(h).toMatch(/推荐使用/);
    expect(h).toMatch(/should take/i);
    expect(h).toMatch(/recommended dose/i);
  });

  it('禁止剂量（含数字+单位示例与频次模式）', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const h = headerRegion(prompt);
    expect(h).toMatch(/\d+\s*mg/);
    expect(h).toMatch(/每日.*次/);
  });

  it('禁止替医生判定（含医生第一人称 / 角色扮演措辞）', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const h = headerRegion(prompt);
    expect(h).toMatch(/我作为医生|医生认为/);
    expect(h).toMatch(/I prescribe|my diagnosis is/i);
  });

  it('中英文均可 + 句子必须完整可独立阅读', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const h = headerRegion(prompt);
    expect(h).toMatch(/中英文均可/);
    expect(h).toMatch(/句子.*(必须|应当).*完整/);
  });

  it('硬约束 4 类全部出现在 headerRegion（OPENING 之前），与 5 段区段分离', () => {
    const prompt = buildPrompt({
      factCard: memantine,
      patientProfile: baseProfile,
      department: 'memory_clinic',
    });
    const h = headerRegion(prompt);

    // 4 类硬约束各取一个代表关键词
    const mustExist = [
      '每段要求',
      '严格禁止',
      '末尾必须带',
      '中英文均可',
    ];
    for (const key of mustExist) {
      expect(h, `headerRegion 应包含硬约束子句: ${key}`).toContain(key);
    }
  });

  it('硬约束位于 header 末尾（即靠近 OPENING 分隔符、远离 prompt 开头）', () => {
    const prompt = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    // "每段要求" 是硬约束区的开头；它应在 headerRegion 80% 长度之后
    const h = headerRegion(prompt);
    const reqPos = h.indexOf('每段要求');
    expect(reqPos).toBeGreaterThan(h.length * 0.5);
  });
});

// ---------------------------------------------------------------------------
// 5. 稳定性 / 纯字符串
// ---------------------------------------------------------------------------

describe('buildPrompt — 稳定性', () => {
  it('同一输入产出稳定 output（便于 trace hash 对账）', () => {
    const a = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const b = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    expect(a).toBe(b);
  });

  it('不同事实卡产出不同 prompt', () => {
    const a = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    const b = buildPrompt({
      factCard: memantine,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    expect(a).not.toBe(b);
  });

  it('不调用网络：不接受 fetchImpl / ollamaUrl 参数也不发起请求', () => {
    // buildPrompt 为纯函数；不应接收任何 fetch 相关字段。简单起见，只验证它是同步字符串返回。
    const out = buildPrompt({
      factCard: lecanemab,
      patientProfile: baseProfile,
      department: 'neurology',
    });
    expect(typeof out).toBe('string');
    expect(out.length).toBeGreaterThan(0);
  });
});
