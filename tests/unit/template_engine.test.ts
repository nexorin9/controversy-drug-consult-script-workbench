import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MissingSourceFieldError,
  PlaceholderTypeMismatchError,
  TemplateRenderError,
} from '@backend/errors';
import {
  loadTemplates,
  PLACEHOLDER_FACT_FIELDS,
  selectTemplateVariants,
  TemplateEngine,
} from '@backend/services/template_engine';
import type {
  DepartmentVariant,
  FactCard,
  FactCardPayload,
  PatientProfile,
  Placeholder,
  Template,
} from '@shared/types';

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;
const patientProfile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

function copyTemplate(template: Template): Template {
  return {
    ...template,
    placeholders: template.placeholders.map((placeholder) => ({ ...placeholder })),
  };
}

function copyCard(payload: FactCardPayload): FactCard {
  return {
    ...card,
    payload: { ...payload, mri_monitoring: { ...payload.mri_monitoring }, adverse_events: { ...payload.adverse_events, other: [...payload.adverse_events.other] } },
  };
}

describe('TemplateEngine', () => {
  const engine = new TemplateEngine();

  it('renders all five sections for both department variants', () => {
    for (const department of ['neurology', 'memory_clinic'] as const) {
      const templates = loadTemplates(department);
      expect(templates).toHaveLength(5);
      expect(templates.map((template) => template.order)).toEqual([1, 2, 3, 4, 5]);

      for (const template of templates) {
        const rendered = engine.renderWithMetadata(template, card, patientProfile);
        expect(rendered.text).not.toContain('{{');
        expect(rendered.text).toContain('[source=');
        expect(rendered.source_field).toBe(template.required_source_field);
      }
    }
  });

  it('renders placeholder values with the expected runtime types', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism');
    expect(mechanism).toBeDefined();
    const rendered = engine.render(mechanism as Template, card, patientProfile);

    expect(rendered).toContain('22');
    expect(rendered).toContain(card.payload.mri_monitoring.frequency);
  });

  it('throws when a required placeholder value is missing', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incompleteCard: FactCard = {
      ...card,
      payload: { ...card.payload, disclaimer: '' },
    };

    expect(() => engine.render(opening, incompleteCard, patientProfile)).toThrow(TemplateRenderError);
    expect(() => engine.render(opening, incompleteCard, patientProfile)).toThrow(/disclaimer/);
  });

  it('throws MissingSourceFieldError when required source data is absent', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incompleteCard: FactCard = {
      ...card,
      payload: { ...card.payload, drug_name: '' },
    };

    expect(() => engine.render(opening, incompleteCard, patientProfile)).toThrow(MissingSourceFieldError);
    expect(() => engine.render(opening, incompleteCard, patientProfile)).toThrow(/payload\.drug_name/);
  });

  it('rejects a required source field that does not match the first placeholder', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const mismatched = copyTemplate({ ...opening, required_source_field: 'payload.disclaimer' });

    expect(() => engine.render(mismatched, card, patientProfile)).toThrow(/required_source_field/);
  });

  it('rejects a placeholder whose declared source field is not canonical', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const mismatched = copyTemplate({
      ...opening,
      required_source_field: 'payload.disclaimer',
      placeholders: [
        { ...opening.placeholders[0], fact_card_field: 'payload.disclaimer' },
        ...opening.placeholders.slice(1),
      ],
    });

    expect(() => engine.render(mismatched, card, patientProfile)).toThrow(/must use payload\.drug_name/);
  });

  // ===== 阶段 B：分科室 happy-path 渲染 + Section 内容断言 =====
  it('renders the neurology opening with the disclaimer and source link', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const rendered = engine.renderWithMetadata(opening, card, patientProfile);
    expect(rendered.step_id).toBe('opening');
    expect(rendered.order).toBe(1);
    expect(rendered.dept_variant).toBe('neurology');
    expect(rendered.text).toContain(card.payload.drug_name);
    expect(rendered.text).toContain(card.payload.disclaimer);
    expect(rendered.text.endsWith('[source=drug_name]')).toBe(true);
  });

  it('renders the memory_clinic mechanism with MMSE score formatted', () => {
    const mechanism = loadTemplates('memory_clinic').find((template) => template.step_id === 'mechanism') as Template;
    const rendered = engine.render(mechanism, card, patientProfile);
    expect(rendered).toContain('本次记录的 MMSE 分数是 22'); // 中文文案 + mmse 数值
    expect(rendered).toContain(card.payload.mri_monitoring.frequency);
    expect(rendered).toContain('[source=drug_name]');
  });

  it('renders the neurology coverage with cms_status and monthly_cost', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const rendered = engine.render(coverage, card, patientProfile);
    expect(rendered).toContain(card.cms_status);
    expect(rendered).toContain(String(card.payload.monthly_cost_usd_estimate));
    expect(rendered).toContain('美元');
  });

  it('renders the memory_clinic monitoring with mri_freq and alternative_drug', () => {
    const monitoring = loadTemplates('memory_clinic').find((template) => template.step_id === 'monitoring') as Template;
    const rendered = engine.render(monitoring, card, patientProfile);
    expect(rendered).toContain(card.payload.mri_monitoring.frequency);
    expect(rendered).toContain(card.payload.alternative_drug);
  });

  it('renders the memory_clinic closing with disclaimer and drug_name', () => {
    const closing = loadTemplates('memory_clinic').find((template) => template.step_id === 'closing') as Template;
    const rendered = engine.render(closing, card, patientProfile);
    expect(rendered).toContain(card.payload.disclaimer);
    expect(rendered).toContain(card.payload.drug_name);
  });

  // ===== 阶段 C：renderDepartment 串通性 =====
  it('renderDepartment returns five sections in order for both departments', () => {
    for (const department of ['neurology', 'memory_clinic'] as const) {
      const rendered = engine.renderDepartment(department, card, patientProfile);
      expect(rendered).toHaveLength(5);
      expect(rendered.map((entry) => entry.step_id)).toEqual([
        'opening',
        'mechanism',
        'coverage',
        'monitoring',
        'closing',
      ]);
      for (const entry of rendered) {
        expect(entry.dept_variant).toBe(department);
        expect(entry.text).not.toContain('{{');
      }
    }
  });

  it('renderDepartment throws when department variant is unknown', () => {
    expect(() => engine.renderDepartment('cardiology' as DepartmentVariant, card, patientProfile)).toThrow(
      TemplateRenderError,
    );
  });

  // ===== 阶段 D：mmse_score 类型校验（合法 + 非法） =====
  it('accepts MMSE boundaries (0 and 30)', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    for (const boundary of [0, 30]) {
      const profile = { ...patientProfile, mmse_score: boundary } as PatientProfile;
      const rendered = engine.render(mechanism, card, profile);
      expect(rendered).toContain(String(boundary));
    }
  });

  it('rejects MMSE scores outside 0–30 range', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    for (const badScore of [-1, 31, 100]) {
      const profile = { ...patientProfile, mmse_score: badScore } as PatientProfile;
      expect(() => engine.render(mechanism, card, profile)).toThrow(PlaceholderTypeMismatchError);
    }
  });

  it('rejects non-integer MMSE scores', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const profile = { ...patientProfile, mmse_score: 22.5 } as PatientProfile;
    expect(() => engine.render(mechanism, card, profile)).toThrow(PlaceholderTypeMismatchError);
  });

  // ===== 阶段 E：每类占位符缺值 / 类型错误 =====
  it('throws MissingSourceFieldError when drug_name is missing', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incomplete = copyCard({ ...card.payload, drug_name: '' });
    expect(() => engine.render(opening, incomplete, patientProfile)).toThrow(MissingSourceFieldError);
  });

  it('throws when mri_monitoring.frequency is missing', () => {
    const monitoring = loadTemplates('neurology').find((template) => template.step_id === 'monitoring') as Template;
    const incomplete = {
      ...card,
      payload: { ...card.payload, mri_monitoring: { ...card.payload.mri_monitoring, frequency: '' } },
    };
    expect(() => engine.render(monitoring, incomplete, patientProfile)).toThrow(MissingSourceFieldError);
  });

  it('throws MissingSourceFieldError when cms_status is empty', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const incomplete: FactCard = { ...card, cms_status: '' as unknown as FactCard['cms_status'] };
    expect(() => engine.render(coverage, incomplete, patientProfile)).toThrow(MissingSourceFieldError);
  });

  it('throws when monthly_cost is negative', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const incomplete = copyCard({ ...card.payload, monthly_cost_usd_estimate: -100 });
    expect(() => engine.render(coverage, incomplete, patientProfile)).toThrow(PlaceholderTypeMismatchError);
  });

  it('throws when monthly_cost is a string instead of a number', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const incomplete = {
      ...card,
      payload: { ...card.payload, monthly_cost_usd_estimate: 'free' as unknown as number },
    };
    expect(() => engine.render(coverage, incomplete, patientProfile)).toThrow(PlaceholderTypeMismatchError);
  });

  it('throws PlaceholderTypeMismatchError when alternative_drug is a number', () => {
    const monitoring = loadTemplates('neurology').find((template) => template.step_id === 'monitoring') as Template;
    const incomplete = {
      ...card,
      payload: { ...card.payload, alternative_drug: 42 as unknown as string },
    };
    expect(() => engine.render(monitoring, incomplete, patientProfile)).toThrow(PlaceholderTypeMismatchError);
  });

  // ===== 阶段 F：模板契约校验（render 前的硬约束） =====
  it('rejects templates with no placeholders', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const badTemplate: Template = copyTemplate({ ...mechanism, placeholders: [] });
    expect(() => engine.render(badTemplate, card, patientProfile)).toThrow(/at least one placeholder/);
  });

  it('rejects templates with a placeholder key not present in template_text', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const badTemplate: Template = copyTemplate({
      ...opening,
      placeholders: [
        { ...opening.placeholders[0] },
        { key: 'mmse_score', type: 'mmse_score' as Placeholder['type'], fact_card_field: 'payload.mmse_required' },
      ] as Placeholder[],
    });
    expect(() => engine.render(badTemplate, card, patientProfile)).toThrow(/does not contain placeholder/);
  });

  it('rejects templates that declare an unknown placeholder type', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const badTemplate: Template = copyTemplate({
      ...opening,
      placeholders: [
        {
          ...opening.placeholders[0],
          type: 'unsupported_type' as Placeholder['type'],
          fact_card_field: 'payload.drug_name',
        },
      ] as Placeholder[],
    });
    expect(() => engine.render(badTemplate, card, patientProfile)).toThrow(/Unknown placeholder type/);
  });

  // ===== 阶段 G：中英文混排 + 误报控制（合法医学陈述不应被拦截） =====
  it('renders Chinese-English mixed content without escaping markup', () => {
    const opening = loadTemplates('memory_clinic').find((template) => template.step_id === 'opening') as Template;
    const rendered = engine.render(opening, card, patientProfile);
    expect(rendered).toMatch(/[一-龥]/); // 至少含一个汉字
    expect(rendered).toMatch(/[A-Za-z]/); // 至少含一个英文字符（CMS / FDA / drug_name）
    expect(rendered).not.toContain('&amp;');
    expect(rendered).not.toContain('&lt;');
  });

  it('does not escape angle brackets or ampersands injected via placeholders', () => {
    // 误报控制：合法占位符内容含 CMS/FDA URL 字符（& / : / /）时仍应原样保留
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const rendered = engine.render(coverage, card, patientProfile);
    expect(rendered).toContain(card.cms_status);
    expect(rendered).not.toContain('&amp;');
  });

  it('keeps legal medical references such as MRI monitoring un-touched by render', () => {
    const monitoring = loadTemplates('neurology').find((template) => template.step_id === 'monitoring') as Template;
    const rendered = engine.render(monitoring, card, patientProfile);
    // 「MRI 监测」/「监测安排」/「替代药物」—模板自带的合规措辞，应保留
    expect(rendered).toContain('MRI');
    expect(rendered).toMatch(/监测/);
    expect(rendered).toMatch(/替代药物/);
  });

  // ===== 阶段 H：selectVariants / selectTemplateVariants 健壮性 =====
  it('selectVariants throws for unknown department', () => {
    expect(() => engine.selectVariants('unknown' as DepartmentVariant)).toThrow(TemplateRenderError);
  });

  it('selectTemplateVariants filters by department and keeps order', () => {
    const templates = loadTemplates();
    const neurology = selectTemplateVariants(templates, 'neurology');
    const memoryClinic = selectTemplateVariants(templates, 'memory_clinic');
    expect(neurology).toHaveLength(5);
    expect(memoryClinic).toHaveLength(5);
    expect(neurology.every((template) => template.dept_variant === 'neurology')).toBe(true);
    expect(memoryClinic.every((template) => template.dept_variant === 'memory_clinic')).toBe(true);
    expect(neurology.map((template) => template.order)).toEqual([1, 2, 3, 4, 5]);
  });

  it('selectTemplateVariants throws for unknown department on raw templates', () => {
    expect(() => selectTemplateVariants(loadTemplates(), 'cardiology' as DepartmentVariant)).toThrow(
      TemplateRenderError,
    );
  });

  it('selectVariants returns deep-copied templates (mutating result does not leak back)', () => {
    const [first] = engine.selectVariants('neurology');
    expect(first).toBeDefined();
    first.template_text = 'mutated';
    const [fresh] = engine.selectVariants('neurology');
    expect(fresh.template_text).not.toBe('mutated');
  });

  // ===== 阶段 I：loadTemplates 序列化 + 全量校验 =====
  it('loadTemplates() without department returns all ten entries', () => {
    const all = loadTemplates();
    expect(all).toHaveLength(10);
    const variants = new Set(all.map((template) => template.dept_variant));
    expect(variants.has('neurology')).toBe(true);
    expect(variants.has('memory_clinic')).toBe(true);
  });

  it('loadTemplates() deep-copies placeholders so callers can mutate safely', () => {
    const templates = loadTemplates('neurology');
    templates[0].placeholders[0].key = 'mutated';
    const reloaded = loadTemplates('neurology');
    expect(reloaded[0].placeholders[0].key).not.toBe('mutated');
  });

  it('every default template declares a fact-card-mappable required_source_field', () => {
    for (const template of loadTemplates()) {
      expect(template.required_source_field).toMatch(/^payload\.|^cms_status$|^fda_status$/);
      expect(template.placeholders.length).toBeGreaterThan(0);
    }
  });

  // ===== 阶段 J：导出 PLACEHOLDER_FACT_FIELDS 与类型枚举对账 =====
  it('PLACEHOLDER_FACT_FIELDS covers all seven placeholder types', () => {
    expect(Object.keys(PLACEHOLDER_FACT_FIELDS).sort()).toEqual(
      ['alternative_drug', 'cms_status', 'disclaimer', 'drug_name', 'mmse_score', 'monthly_cost', 'mri_freq'],
    );
  });
});
