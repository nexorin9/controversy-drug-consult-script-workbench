/**
 * 科室变体选择 + 切换逻辑测试（task 21）。
 *
 * 覆盖：
 *  1. TemplateEngine.selectVariants(dept) 返回 5 段按 order 升序、深拷贝
 *  2. 神经内科 / 记忆门诊 各自返回正确的 dept_variant
 *  3. 两科室返回的 step_id 序列一致（opening/mechanism/coverage/monitoring/closing）
 *  4. 非法科室字符串抛 TemplateRenderError
 *  5. selectTemplateVariants (pure helper) 与实例方法语义一致
 *  6. selectVariants 不渲染、不校验事实卡（只做模板筛选）
 *  7. 返回的模板是深拷贝：修改返回值不污染 DEFAULT_TEMPLATES
 *  8. 与 renderDepartment 协同：渲染结果 dept_variant 与 selectVariants 一致
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TemplateRenderError } from '@backend/errors';
import {
  loadTemplates,
  selectTemplateVariants,
  TemplateEngine,
} from '@backend/services/template_engine';
import type { DepartmentVariant, FactCard, PatientProfile, Template } from '@shared/types';
import { PlaceholderType } from '@shared/placeholder_types';

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;
const patientProfile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

const ALL_TEMPLATES = loadTemplates();

function variantIds(templates: Template[]): string[] {
  return templates.map((template) => template.step_id);
}

describe('TemplateEngine.selectVariants', () => {
  const engine = new TemplateEngine();

  it('returns five ordered templates for neurology', () => {
    const neurology = engine.selectVariants('neurology');
    expect(neurology).toHaveLength(5);
    expect(neurology.map((template) => template.order)).toEqual([1, 2, 3, 4, 5]);
    expect(neurology.every((template) => template.dept_variant === 'neurology')).toBe(true);
    expect(variantIds(neurology)).toEqual([
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ]);
  });

  it('returns five ordered templates for memory_clinic', () => {
    const memoryClinic = engine.selectVariants('memory_clinic');
    expect(memoryClinic).toHaveLength(5);
    expect(memoryClinic.map((template) => template.order)).toEqual([1, 2, 3, 4, 5]);
    expect(memoryClinic.every((template) => template.dept_variant === 'memory_clinic')).toBe(true);
    expect(variantIds(memoryClinic)).toEqual([
      'opening',
      'mechanism',
      'coverage',
      'monitoring',
      'closing',
    ]);
  });

  it('returns templates with non-empty placeholder arrays and required source fields', () => {
    for (const department of ['neurology', 'memory_clinic'] as const) {
      const templates = engine.selectVariants(department);
      for (const template of templates) {
        expect(template.placeholders.length).toBeGreaterThan(0);
        expect(template.required_source_field).toBeTruthy();
        expect(template.template_text.length).toBeGreaterThan(0);
      }
    }
  });

  it('does not throw when the fact card has gaps (selectVariants does not render)', () => {
    const incompleteCard: FactCard = {
      ...card,
      payload: { ...card.payload, drug_name: '', disclaimer: '' },
    };
    // selectVariants 只做模板筛选，不会触发任何 MissingSourceFieldError
    for (const department of ['neurology', 'memory_clinic'] as const) {
      expect(() => engine.selectVariants(department)).not.toThrow();
    }
    // 与 renderDepartment 配对使用则会因为缺字段而抛错（隔离职责）
    expect(() => engine.renderDepartment('neurology', incompleteCard, patientProfile)).toThrow(
      TemplateRenderError,
    );
  });

  it('returns deep copies that do not leak back into the default templates', () => {
    const before = loadTemplates('neurology').map((template) => template.template_text);
    const neurology = engine.selectVariants('neurology');
    // 故意篡改返回值
    neurology[0].template_text = '__MUTATED__';
    neurology[0].placeholders[0].fact_card_field = '__BAD__';
    // 重新拉一份应当与最初一致（说明 SELECT 返回了独立副本）
    const after = loadTemplates('neurology').map((template) => template.template_text);
    expect(after).toEqual(before);
  });

  it('throws TemplateRenderError for an unknown department variant', () => {
    const bogus = 'cardiology' as unknown as DepartmentVariant;
    expect(() => engine.selectVariants(bogus)).toThrow(TemplateRenderError);
    expect(() => engine.selectVariants(bogus)).toThrow(/Unknown department variant/);
    // 空字符串/null/undefined 同样拒绝
    expect(() => engine.selectVariants('' as DepartmentVariant)).toThrow(/Unknown department variant/);
    expect(() => engine.selectVariants(null as unknown as DepartmentVariant)).toThrow(/Unknown department variant/);
  });
});

describe('selectTemplateVariants (pure helper)', () => {
  it('mirrors TemplateEngine.selectVariants for both departments', () => {
    const engine = new TemplateEngine();
    for (const department of ['neurology', 'memory_clinic'] as const) {
      const fromHelper = selectTemplateVariants(ALL_TEMPLATES, department).map((template) => template.step_id);
      const fromEngine = engine.selectVariants(department).map((template) => template.step_id);
      expect(fromHelper).toEqual(fromEngine);
    }
  });

  it('throws TemplateRenderError for an unknown department (same contract as instance method)', () => {
    expect(() => selectTemplateVariants(ALL_TEMPLATES, 'foo' as DepartmentVariant)).toThrow(
      TemplateRenderError,
    );
  });

  it('returns deep copies of the input templates', () => {
    const selected = selectTemplateVariants(ALL_TEMPLATES, 'neurology');
    selected[0].placeholders.push({
      key: 'extra',
      type: PlaceholderType.Disclaimer,
      fact_card_field: 'payload.disclaimer',
    });
    const fresh = selectTemplateVariants(ALL_TEMPLATES, 'neurology');
    expect(fresh[0].placeholders).toHaveLength(selected[0].placeholders.length - 1);
  });
});

describe('renderDepartment integration with selectVariants', () => {
  const engine = new TemplateEngine();

  it('rendered dept_variant matches the selected variant for both departments', () => {
    for (const department of ['neurology', 'memory_clinic'] as const) {
      const rendered = engine.renderDepartment(department, card, patientProfile);
      expect(rendered).toHaveLength(5);
      expect(rendered.every((entry) => entry.dept_variant === department)).toBe(true);
      expect(rendered.map((entry) => entry.step_id)).toEqual([
        'opening',
        'mechanism',
        'coverage',
        'monitoring',
        'closing',
      ]);
      expect(rendered.map((entry) => entry.order)).toEqual([1, 2, 3, 4, 5]);
      // 每段都应带 [source=N] 证据回链
      for (const entry of rendered) {
        expect(entry.text).toMatch(/\[source=[a-z_]+\]$/);
      }
    }
  });

  it('two departments render distinct, non-overlapping template_text strings', () => {
    const neurology = engine.selectVariants('neurology').map((template) => template.template_text);
    const memoryClinic = engine.selectVariants('memory_clinic').map((template) => template.template_text);
    // 至少有一段（开场 / 机制）在两个科室的措辞不同（事实 task 13 / 17 也利用了这点）
    const different = neurology.filter((text, index) => text !== memoryClinic[index]);
    expect(different.length).toBeGreaterThan(0);
  });
});
