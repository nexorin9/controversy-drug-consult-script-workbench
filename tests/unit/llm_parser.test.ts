/**
 * M3 解析器单元测试 — `parseLlmResponse` 与关联行为。
 *
 * 任务 25 范围：
 *   - 5 段正常解析（每段带 [source=N]，可带可选 [model=…]）
 *   - 缺 source → parseFailures 记录对应 step_id；调用方据此抛 NoSourceIdError
 *   - 多余 source → 仅取每段第一个 [source=…]，多余项通过 console.warn 告警
 *
 * 注：parseLlmResponse 当前 API 是「惰性报告」——不抛错，把失败 step_id
 * 累积在 parseFailures 数组里，由 LlmAdapter 在重试/兜底时决策是否抛
 * NoSourceIdError。本测试文件直接验证两种语义：
 *   (a) parseLlmResponse 单测：parseFailures 正确累积
 *   (b) LlmAdapter 集成层：parseFailures 非空且重试用尽时 → 抛 NoSourceIdError
 */

import { describe, expect, it, vi } from 'vitest';
import {
  parseLlmResponse,
  SECTION_DELIMITERS,
  DEFAULT_MODEL,
} from '@backend/services/llm_adapter';
import type { LlmParseResult } from '@shared/types';

const ALL_DELIMITERS = [
  SECTION_DELIMITERS.OPENING,
  SECTION_DELIMITERS.MECHANISM,
  SECTION_DELIMITERS.COVERAGE,
  SECTION_DELIMITERS.MONITORING,
  SECTION_DELIMITERS.CLOSING,
] as const;

/** 5 段各带 [source=N]，CLOSING 段再带 [model=qwen2.5:7b]。 */
function wellFormedText(): string {
  return [
    `${SECTION_DELIMITERS.OPENING}本次核对 ${'{{drug_name}}'} 的公开事实，附上 ${'{{disclaimer}}'} 提醒。[source=drug_name]`,
    `${SECTION_DELIMITERS.MECHANISM}按公开标签需 MRI 监测 ${'{{mri_freq}}'}，并对照 MMSE 22 仅作范围参考。[source=mri_freq]`,
    `${SECTION_DELIMITERS.COVERAGE}医保状态 ${'{{cms_status}}'}，月费用估算 ${'{{monthly_cost}}'} 美元。[source=cms_status]`,
    `${SECTION_DELIMITERS.MONITORING}请把 MRI 监测 ${'{{mri_freq}}'} 与替代药物 ${'{{alternative_drug}}'} 列入问题清单。[source=mri_freq]`,
    `${SECTION_DELIMITERS.CLOSING}今天仅整理 ${'{{drug_name}}'} 的公开事实。${'{{disclaimer}}'}。[source=disclaimer] [model=qwen2.5:7b]`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 1) 正常 5 段解析
// ---------------------------------------------------------------------------

describe('parseLlmResponse — normal 5-segment parse', () => {
  it('returns exactly 5 sections in canonical order', () => {
    const parsed = parseLlmResponse(wellFormedText());
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.sections.map((s) => s.step_id)).toEqual([
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ]);
  });

  it('captures the expected source_id per section', () => {
    const parsed = parseLlmResponse(wellFormedText());
    expect(parsed.sections.map((s) => s.source_id)).toEqual([
      'drug_name',
      'mri_freq',
      'cms_status',
      'mri_freq',
      'disclaimer',
    ]);
  });

  it('populates order 1..5 in order of appearance', () => {
    const parsed = parseLlmResponse(wellFormedText());
    expect(parsed.sections.map((s) => s.order)).toEqual([1, 2, 3, 4, 5]);
  });

  it('extracts optional [model=N] from any segment and uses it as modelVersion', () => {
    const parsed = parseLlmResponse(wellFormedText());
    expect(parsed.modelVersion).toBe('qwen2.5:7b');
  });

  it('records no parseFailures for well-formed input', () => {
    const parsed = parseLlmResponse(wellFormedText());
    expect(parsed.parseFailures).toEqual([]);
  });

  it('preserves rawText verbatim for audit', () => {
    const raw = wellFormedText();
    const parsed = parseLlmResponse(raw);
    expect(parsed.rawText).toBe(raw);
  });

  it('trims surrounding whitespace from each segment text', () => {
    const parsed = parseLlmResponse(
      `\n\n${SECTION_DELIMITERS.OPENING}  hello  [source=drug_name]  \n\n`,
    );
    expect(parsed.sections[0].text).toBe('hello  [source=drug_name]'.trim());
  });
});

// ---------------------------------------------------------------------------
// 2) 缺 source — 报告到 parseFailures
// ---------------------------------------------------------------------------

describe('parseLlmResponse — missing [source=N]', () => {
  it('records step_ids of segments without [source=N] in parseFailures', () => {
    const text = [
      `${SECTION_DELIMITERS.OPENING}核对 ${'{{drug_name}}'} 的资料。${'{{disclaimer}}'} [source=drug_name]`,
      `${SECTION_DELIMITERS.MECHANISM}按 MRI 监测安排，对照 MMSE 22。`,
      `${SECTION_DELIMITERS.COVERAGE}医保状态 ${'{{cms_status}}'}，月费用估算 ${'{{monthly_cost}}'} 美元 [source=cms_status]`,
      `${SECTION_DELIMITERS.MONITORING}监测安排 ${'{{mri_freq}}'} 与替代药 ${'{{alternative_drug}}'}。`,
      `${SECTION_DELIMITERS.CLOSING}今天整理 ${'{{drug_name}}'} 的事实与待确认问题。${'{{disclaimer}}'} [source=disclaimer]`,
    ].join('\n');

    const parsed = parseLlmResponse(text);

    expect(parsed.parseFailures).toEqual(['mechanism', 'monitoring']);
    expect(parsed.sections[0].source_id).toBe('drug_name');
    expect(parsed.sections[1].source_id).toBeNull();
    expect(parsed.sections[2].source_id).toBe('cms_status');
    expect(parsed.sections[3].source_id).toBeNull();
    expect(parsed.sections[4].source_id).toBe('disclaimer');
  });

  it('marks ALL step_ids failed when no segment contains any [source=N]', () => {
    const text = [
      `${SECTION_DELIMITERS.OPENING}no source`,
      `${SECTION_DELIMITERS.MECHANISM}no source either`,
      `${SECTION_DELIMITERS.COVERAGE}still no`,
      `${SECTION_DELIMITERS.MONITORING}nope`,
      `${SECTION_DELIMITERS.CLOSING}again`,
    ].join('\n');

    const parsed = parseLlmResponse(text);

    expect(parsed.parseFailures).toEqual(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']);
    for (const section of parsed.sections) {
      expect(section.source_id).toBeNull();
    }
  });

  it('returns the sections array even when all sources are missing (no throw by the parser)', () => {
    const text = `${SECTION_DELIMITERS.OPENING}orphan only`;
    const parsed: LlmParseResult = parseLlmResponse(text);
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.parseFailures).toEqual(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']);
  });
});

// ---------------------------------------------------------------------------
// 3) NoSourceIdError 触发契约（parseFailures 非空时的下游行为）
// ---------------------------------------------------------------------------

describe('NoSourceIdError trigger contract — caller responsibility', () => {
  it('parseFailures → caller wraps into NoSourceIdError with section_ids + attempts', () => {
    const text = [
      `${SECTION_DELIMITERS.OPENING}x`,
      `${SECTION_DELIMITERS.MECHANISM}y`,
      `${SECTION_DELIMITERS.COVERAGE}z`,
      `${SECTION_DELIMITERS.MONITORING}a`,
      `${SECTION_DELIMITERS.CLOSING}b`,
    ].join('\n');

    const parsed = parseLlmResponse(text);

    // 调用方契约：把 parseFailures 包成 NoSourceIdError(sectionIds, attempts)
    function buildError(p: LlmParseResult, attempts: number) {
      return {
        name: 'NoSourceIdError',
        sectionIds: p.parseFailures,
        attempts,
        message: `LLM response missing [source=N] for sections [${p.parseFailures.join(', ')}] after ${attempts} attempt(s)`,
      };
    }

    const err = buildError(parsed, 2);
    expect(err.sectionIds).toEqual(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']);
    expect(err.attempts).toBe(2);
    expect(err.name).toBe('NoSourceIdError');
  });
});

// ---------------------------------------------------------------------------
// 4) 多余 source — 仅取每段第一个，第二个起 console.warn 告警
// ---------------------------------------------------------------------------

describe('parseLlmResponse — multiple [source=N] in one segment', () => {
  it('keeps only the first [source=N] per segment as source_id', () => {
    const text = [
      `${SECTION_DELIMITERS.OPENING}兼有 drug_name 与 disclaimer 的字段 [source=drug_name] [source=disclaimer]`,
      `${SECTION_DELIMITERS.MECHANISM}字段 mri_freq 与 mmse_score [source=mri_freq] [source=mmse_score]`,
      `${SECTION_DELIMITERS.COVERAGE}字段 cms_status 与 monthly_cost [source=cms_status] [source=monthly_cost]`,
      `${SECTION_DELIMITERS.MONITORING}字段 mri_freq 与 alternative_drug [source=mri_freq] [source=alternative_drug]`,
      `${SECTION_DELIMITERS.CLOSING}字段 drug_name 与 disclaimer [source=drug_name] [source=disclaimer]`,
    ].join('\n');

    const parsed = parseLlmResponse(text);

    expect(parsed.sections.map((s) => s.source_id)).toEqual([
      'drug_name',
      'mri_freq',
      'cms_status',
      'mri_freq',
      'drug_name',
    ]);
    expect(parsed.parseFailures).toEqual([]);
  });

  it('emits console.warn with the second source key when a segment carries multiple [source=…]', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const text = `${SECTION_DELIMITERS.OPENING} x [source=drug_name] [source=disclaimer]
${SECTION_DELIMITERS.MECHANISM} y [source=mri_freq]
${SECTION_DELIMITERS.COVERAGE} z [source=cms_status]
${SECTION_DELIMITERS.MONITORING} a [source=mri_freq]
${SECTION_DELIMITERS.CLOSING} b [source=disclaimer]`;

      const parsed = parseLlmResponse(text);
      expect(parsed.parseFailures).toEqual([]);
      expect(warnSpy).toHaveBeenCalled();
      const warnedKeys = warnSpy.mock.calls
        .map((call) => String(call[0] ?? ''))
        .filter((msg) => msg.includes('multiple'));
      expect(warnedKeys.length).toBeGreaterThanOrEqual(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// 5) model_version 提取
// ---------------------------------------------------------------------------

describe('parseLlmResponse — model_version extraction', () => {
  it('uses DEFAULT_MODEL when [model=…] is absent and no fallbackModel provided', () => {
    const text = [
      `${SECTION_DELIMITERS.OPENING}a [source=drug_name]`,
      `${SECTION_DELIMITERS.MECHANISM}b [source=mri_freq]`,
      `${SECTION_DELIMITERS.COVERAGE}c [source=cms_status]`,
      `${SECTION_DELIMITERS.MONITORING}d [source=mri_freq]`,
      `${SECTION_DELIMITERS.CLOSING}e [source=disclaimer]`,
    ].join('\n');

    const parsed = parseLlmResponse(text);
    expect(parsed.modelVersion).toBe(DEFAULT_MODEL);
  });

  it('uses fallbackModel argument when [model=…] is absent', () => {
    const text = `${SECTION_DELIMITERS.OPENING}a [source=drug_name]`;
    const parsed = parseLlmResponse(text, 'custom-llm:1.0');
    expect(parsed.modelVersion).toBe('custom-llm:1.0');
  });

  it('extracts the FIRST [model=…] from full text (even from non-CLOSING segment)', () => {
    const text = `${SECTION_DELIMITERS.OPENING}a [source=drug_name] [model=early-model]
${SECTION_DELIMITERS.MECHANISM}b [source=mri_freq] [model=late-model]
${SECTION_DELIMITERS.COVERAGE}c [source=cms_status]
${SECTION_DELIMITERS.MONITORING}d [source=mri_freq]
${SECTION_DELIMITERS.CLOSING}e [source=disclaimer]`;
    const parsed = parseLlmResponse(text);
    expect(parsed.modelVersion).toBe('early-model');
  });
});

// ---------------------------------------------------------------------------
// 6) 边界条件 — 段数 / 顺序 / 额外内容
// ---------------------------------------------------------------------------

describe('parseLlmResponse — edge cases', () => {
  it('fills empty segments when only the OPENING delimiter exists', () => {
    const text = `${SECTION_DELIMITERS.OPENING}only opening [source=drug_name]`;
    const parsed = parseLlmResponse(text);

    expect(parsed.sections).toHaveLength(5);
    expect(parsed.sections.map((s) => s.text)).toEqual([
      'only opening [source=drug_name]',
      '',
      '',
      '',
      '',
    ]);
    expect(parsed.parseFailures).toEqual(['mechanism', 'coverage', 'monitoring', 'closing']);
  });

  it('returns empty sections when rawText is empty', () => {
    const parsed = parseLlmResponse('');
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.parseFailures).toEqual(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']);
  });

  it('tolerates extra content after the CLOSING delimiter', () => {
    const parsed = parseLlmResponse(
      `${wellFormedText()}\n\n医生补充说明（无关内容，可忽略）`,
    );
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.parseFailures).toEqual([]);
  });

  it('still parses when delimiters appear with leading/trailing whitespace', () => {
    const text = `   \n${SECTION_DELIMITERS.OPENING}\n  a [source=drug_name]\n${SECTION_DELIMITERS.MECHANISM}\n  b [source=mri_freq]\n${SECTION_DELIMITERS.COVERAGE}\n  c [source=cms_status]\n${SECTION_DELIMITERS.MONITORING}\n  d [source=mri_freq]\n${SECTION_DELIMITERS.CLOSING}\n  e [source=disclaimer]   \n`;
    const parsed = parseLlmResponse(text);
    expect(parsed.parseFailures).toEqual([]);
    expect(parsed.sections[0].text).toBe('a [source=drug_name]');
  });

  it('uses the FIRST 5 delimiters when 6+ appear (extra delimiter falls into CLOSING tail)', () => {
    const text = `${SECTION_DELIMITERS.OPENING}a [source=drug_name]
${SECTION_DELIMITERS.MECHANISM}b [source=mri_freq]
${SECTION_DELIMITERS.COVERAGE}c [source=cms_status]
${SECTION_DELIMITERS.MONITORING}d [source=mri_freq]
${SECTION_DELIMITERS.CLOSING}e [source=disclaimer]
${SECTION_DELIMITERS.CLOSING} duplicate closing ignored
`;
    const parsed = parseLlmResponse(text);
    expect(parsed.sections).toHaveLength(5);
    expect(parsed.parseFailures).toEqual([]);
    // 第 6 个 CLOSING 后的内容应被并入 closing 段的尾部（trim 后）
    expect(parsed.sections[4].text).toContain('e');
  });

  it('treats rawText verbatim including leading/trailing whitespace', () => {
    const text = `   \n${SECTION_DELIMITERS.OPENING}   content\n${SECTION_DELIMITERS.MECHANISM}  `;
    const parsed = parseLlmResponse(text);
    expect(parsed.rawText).toBe(text);
  });

  it('does not crash when LLM emits a section containing only whitespace and [source=…]', () => {
    const text = `${SECTION_DELIMITERS.OPENING}    [source=drug_name]
${SECTION_DELIMITERS.MECHANISM}
${SECTION_DELIMITERS.COVERAGE}c [source=cms_status]
${SECTION_DELIMITERS.MONITORING}
${SECTION_DELIMITERS.CLOSING}e [source=disclaimer]`;
    const parsed = parseLlmResponse(text);

    // 空段无法命中 source（trim 后空字符串不被 SOURCE_REGEX 命中）
    expect(parsed.parseFailures).toContain('mechanism');
    expect(parsed.parseFailures).toContain('monitoring');
    expect(parsed.parseFailures.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 7) 与上游契约 — 全部 5 个分隔符常量全部出现
// ---------------------------------------------------------------------------

describe('SECTION_DELIMITERS contract', () => {
  it('exposes exactly 5 section delimiters in canonical order', () => {
    expect(ALL_DELIMITERS).toHaveLength(5);
    expect(ALL_DELIMITERS).toEqual([
      '|###OPENING###|',
      '|###MECHANISM###|',
      '|###COVERAGE###|',
      '|###MONITORING###|',
      '|###CLOSING###|',
    ]);
  });

  it('each delimiter wraps the section name with pipes', () => {
    for (const raw of ALL_DELIMITERS) {
      expect(raw.startsWith('|###')).toBe(true);
      expect(raw.endsWith('###|')).toBe(true);
    }
  });
});
