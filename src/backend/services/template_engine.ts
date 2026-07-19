import Handlebars from 'handlebars';
import templateConfig from '../../../config/templates.json';
import {
  MissingSourceFieldError,
  PlaceholderTypeMismatchError,
  TemplateRenderError,
} from '../errors.js';
import type {
  DepartmentVariant,
  FactCard,
  PatientProfile,
  Placeholder,
  PlaceholderType,
  RenderedTemplate,
  Template,
} from '../../shared/types.js';

// Re-export so existing consumers (`import { TemplateRenderError } from
// '@backend/services/template_engine'`) keep working without churn.
export { MissingSourceFieldError, PlaceholderTypeMismatchError, TemplateRenderError };

/**
 * The source path for each supported placeholder. Keeping this mapping next to
 * the renderer makes a template unable to silently point at an unrelated field.
 */
export const PLACEHOLDER_FACT_FIELDS: Record<PlaceholderType, string> = {
  drug_name: 'payload.drug_name',
  mmse_score: 'payload.mmse_required',
  mri_freq: 'payload.mri_monitoring.frequency',
  cms_status: 'cms_status',
  monthly_cost: 'payload.monthly_cost_usd_estimate',
  alternative_drug: 'payload.alternative_drug',
  disclaimer: 'payload.disclaimer',
};

type TemplateConfig = readonly Template[];

const DEFAULT_TEMPLATES = templateConfig as Template[];

function copyTemplate(template: Template): Template {
  return {
    ...template,
    placeholders: template.placeholders.map((placeholder) => ({ ...placeholder })),
  };
}

function readPath(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, segment) => {
    if (value === null || value === undefined || typeof value !== 'object') {
      return undefined;
    }
    return (value as Record<string, unknown>)[segment];
  }, root);
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

function assertPlaceholderValue(
  placeholder: Placeholder,
  value: unknown,
  patientProfile: PatientProfile,
  stepId: string,
): unknown {
  if (placeholder.type === 'mmse_score') {
    const score = patientProfile.mmse_score;
    if (!Number.isInteger(score) || score < 0 || score > 30) {
      throw new PlaceholderTypeMismatchError(
        stepId,
        placeholder.key,
        placeholder.type,
        `mmse_score must be an integer from 0 to 30 (received ${String(score)})`,
      );
    }
    return score;
  }

  if (!hasValue(value)) {
    throw new MissingSourceFieldError(stepId, placeholder.fact_card_field);
  }

  if (
    placeholder.type === 'drug_name' ||
    placeholder.type === 'mri_freq' ||
    placeholder.type === 'cms_status' ||
    placeholder.type === 'alternative_drug' ||
    placeholder.type === 'disclaimer'
  ) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new PlaceholderTypeMismatchError(
        stepId,
        placeholder.key,
        placeholder.type,
        `expected non-empty string (received ${typeof value})`,
      );
    }
    return value;
  }

  if (placeholder.type === 'monthly_cost') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new PlaceholderTypeMismatchError(
        stepId,
        placeholder.key,
        placeholder.type,
        `expected non-negative finite number (received ${String(value)})`,
      );
    }
    return value;
  }

  return value;
}

/**
 * Handlebars renderer for the five evidence-backed conversation sections.
 * It intentionally emits no clinical recommendation; it only interpolates
 * values already present in a fact card or the local patient profile.
 */
export class TemplateEngine {
  public constructor(private readonly templates: TemplateConfig = DEFAULT_TEMPLATES) {}

  public render(template: Template, factCard: FactCard, patientProfile: PatientProfile): string {
    return this.renderWithMetadata(template, factCard, patientProfile).text;
  }

  public renderWithMetadata(
    template: Template,
    factCard: FactCard,
    patientProfile: PatientProfile,
  ): RenderedTemplate {
    this.validateTemplate(template);

    const requiredSource = readPath(factCard, template.required_source_field);
    if (!hasValue(requiredSource)) {
      throw new MissingSourceFieldError(template.step_id, template.required_source_field);
    }

    const values: Record<string, unknown> = {};
    for (const placeholder of template.placeholders) {
      const rawValue = placeholder.type === 'mmse_score'
        ? patientProfile.mmse_score
        : readPath(factCard, placeholder.fact_card_field);
      values[placeholder.key] = assertPlaceholderValue(
        placeholder,
        rawValue,
        patientProfile,
        template.step_id,
      );
    }

    const compiled = Handlebars.compile(template.template_text, {
      noEscape: true,
      strict: true,
    });
    const text = compiled(values);
    const sourceId = template.placeholders[0]?.key ?? template.required_source_field;

    return {
      step_id: template.step_id,
      order: template.order,
      dept_variant: template.dept_variant,
      text: `${text} [source=${sourceId}]`,
      source_field: template.required_source_field,
    };
  }

  public renderDepartment(
    department: DepartmentVariant,
    factCard: FactCard,
    patientProfile: PatientProfile,
  ): RenderedTemplate[] {
    return this.selectVariants(department).map((template) =>
      this.renderWithMetadata(template, factCard, patientProfile),
    );
  }

  /**
   * 返回指定科室对应的 5 段模板（按 order 升序，深拷贝避免外部修改）。
   *
   * - 仅做模板筛选，不渲染、不做事实卡 / 患者画像校验。
   * - 非法科室变体（如 'unknown' / 'cardiology'）抛 `TemplateRenderError`，
   *   让 SPA 路由层与 script_orchestrator 早失败而非悄悄漏掉 5 段。
   * - 与 `renderDepartment` 共用同一条过滤路径，结果稳定一致。
   */
  public selectVariants(department: DepartmentVariant): Template[] {
    if (department !== 'neurology' && department !== 'memory_clinic') {
      throw new TemplateRenderError(
        `Unknown department variant: ${String(department)} (expected 'neurology' | 'memory_clinic')`,
      );
    }
    return this.templates
      .filter((template) => template.dept_variant === department)
      .sort((left, right) => left.order - right.order)
      .map((template) => copyTemplate(template));
  }

  private validateTemplate(template: Template): void {
    if (!template || typeof template !== 'object') {
      throw new TemplateRenderError('Template must be an object');
    }
    if (!template.step_id || !template.template_text || !Array.isArray(template.placeholders)) {
      throw new TemplateRenderError('Template is missing step_id, template_text, or placeholders', template.step_id);
    }
    if (template.placeholders.length === 0) {
      throw new TemplateRenderError('Template must declare at least one placeholder', template.step_id);
    }

    const firstPlaceholder = template.placeholders[0];
    if (template.required_source_field !== firstPlaceholder.fact_card_field) {
      throw new TemplateRenderError(
        `required_source_field ${template.required_source_field} does not match first placeholder ${firstPlaceholder.fact_card_field}`,
        template.step_id,
      );
    }

    for (const placeholder of template.placeholders) {
      const expectedField = PLACEHOLDER_FACT_FIELDS[placeholder.type];
      if (!expectedField) {
        throw new TemplateRenderError(`Unknown placeholder type ${String(placeholder.type)}`, template.step_id);
      }
      if (placeholder.fact_card_field !== expectedField) {
        throw new TemplateRenderError(
          `Placeholder ${placeholder.key} of type ${placeholder.type} must use ${expectedField}`,
          template.step_id,
        );
      }
      if (!template.template_text.includes(`{{${placeholder.key}}}`)) {
        throw new TemplateRenderError(
          `Template does not contain placeholder {{${placeholder.key}}}`,
          template.step_id,
        );
      }
    }
  }
}

export const templateEngine = new TemplateEngine();

export function renderTemplate(
  template: Template,
  factCard: FactCard,
  patientProfile: PatientProfile,
): string {
  return templateEngine.render(template, factCard, patientProfile);
}

export function loadTemplates(department?: DepartmentVariant): Template[] {
  return DEFAULT_TEMPLATES
    .filter((template) => department === undefined || template.dept_variant === department)
    .map((template) => ({ ...template, placeholders: template.placeholders.map((placeholder) => ({ ...placeholder })) }))
    .sort((left, right) => left.order - right.order);
}

/**
 * Pure helper: filter the given templates by department variant (no instance needed).
 *
 * Mirrors `TemplateEngine.selectVariants` so callers that only need filtering
 * (e.g. the BFF `scripts/generate` route validating the request payload before
 * rendering, or future SPA route preloaders) don't have to instantiate a
 * TemplateEngine. Unknown department → `TemplateRenderError` (same contract).
 */
export function selectTemplateVariants(
  templates: readonly Template[],
  department: DepartmentVariant,
): Template[] {
  if (department !== 'neurology' && department !== 'memory_clinic') {
    throw new TemplateRenderError(
      `Unknown department variant: ${String(department)} (expected 'neurology' | 'memory_clinic')`,
    );
  }
  return templates
    .filter((template) => template.dept_variant === department)
    .sort((left, right) => left.order - right.order)
    .map(copyTemplate);
}
