import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MissingSourceFieldError,
  PlaceholderTypeMismatchError,
  TemplateRenderError,
} from '@backend/errors';
import {
  TemplateEngine,
  loadTemplates,
} from '@backend/services/template_engine';
import type { FactCard, PatientProfile, Template } from '@shared/types';

const cardPath = resolve(process.cwd(), 'fixtures', 'cards', 'lecanemab.json');
const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FactCard;

const baselineProfile: PatientProfile = {
  mmse_score: 22,
  family_decision: 'shared',
  insurance_status: 'covered',
};

describe('TemplateEngine — required_source_field enforcement', () => {
  const engine = new TemplateEngine();

  it('throws MissingSourceFieldError when required_source_field is missing on opening template', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incomplete: FactCard = {
      ...card,
      payload: { ...card.payload, drug_name: '' },
    };

    let caught: unknown;
    try {
      engine.render(opening, incomplete, baselineProfile);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MissingSourceFieldError);
    expect(caught).toBeInstanceOf(TemplateRenderError); // subtype hierarchy
    expect((caught as MissingSourceFieldError).stepId).toBe('opening');
    expect((caught as MissingSourceFieldError).fieldName).toBe('payload.drug_name');
    expect((caught as Error).message).toContain('payload.drug_name');
    expect((caught as Error).message).toContain('opening');
  });

  it('throws MissingSourceFieldError when coverage template is missing cms_status', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const incomplete: FactCard = { ...card, cms_status: undefined as unknown as FactCard['cms_status'] };

    expect(() => engine.render(coverage, incomplete, baselineProfile)).toThrow(MissingSourceFieldError);
    expect(() => engine.render(coverage, incomplete, baselineProfile)).toThrow(/cms_status/);
  });

  it('throws MissingSourceFieldError when disclaimer field is empty (whitespace only)', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incomplete: FactCard = {
      ...card,
      payload: { ...card.payload, disclaimer: '   ' },
    };

    expect(() => engine.render(opening, incomplete, baselineProfile)).toThrow(MissingSourceFieldError);
    expect(() => engine.render(opening, incomplete, baselineProfile)).toThrow(/payload\.disclaimer/);
  });

  it('throws MissingSourceFieldError when monitoring template is missing nested mri_monitoring.frequency', () => {
    const monitoring = loadTemplates('neurology').find((template) => template.step_id === 'monitoring') as Template;
    const incomplete: FactCard = {
      ...card,
      payload: {
        ...card.payload,
        mri_monitoring: { ...card.payload.mri_monitoring, frequency: '' },
      },
    };

    expect(() => engine.render(monitoring, incomplete, baselineProfile)).toThrow(MissingSourceFieldError);
    expect(() => engine.render(monitoring, incomplete, baselineProfile)).toThrow(/payload\.mri_monitoring\.frequency/);
  });

  it('survives happy-path render — no exception, [source=N] preserved', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const text = engine.render(opening, card, baselineProfile);
    expect(text).toContain('Lecanemab');
    expect(text).toMatch(/\[source=[a-z_]+\]$/);
  });
});

describe('TemplateEngine — placeholder runtime type checks', () => {
  const engine = new TemplateEngine();

  it('throws PlaceholderTypeMismatchError when mmse_score is non-integer', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const badProfile: PatientProfile = { ...baselineProfile, mmse_score: 22.5 };

    let caught: unknown;
    try {
      engine.render(mechanism, card, badProfile);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PlaceholderTypeMismatchError);
    expect(caught).toBeInstanceOf(TemplateRenderError);
    expect((caught as PlaceholderTypeMismatchError).placeholderKey).toBe('mmse_score');
    expect((caught as PlaceholderTypeMismatchError).expectedType).toBe('mmse_score');
    expect((caught as PlaceholderTypeMismatchError).stepId).toBe('mechanism');
  });

  it('throws PlaceholderTypeMismatchError when mmse_score is below 0', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const badProfile: PatientProfile = { ...baselineProfile, mmse_score: -1 };

    expect(() => engine.render(mechanism, card, badProfile)).toThrow(PlaceholderTypeMismatchError);
    expect(() => engine.render(mechanism, card, badProfile)).toThrow(/0 to 30/);
  });

  it('throws PlaceholderTypeMismatchError when mmse_score is above 30', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const badProfile: PatientProfile = { ...baselineProfile, mmse_score: 31 };

    expect(() => engine.render(mechanism, card, badProfile)).toThrow(PlaceholderTypeMismatchError);
    expect(() => engine.render(mechanism, card, badProfile)).toThrow(/0 to 30/);
  });

  it('throws PlaceholderTypeMismatchError when mmse_score is NaN', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const badProfile: PatientProfile = { ...baselineProfile, mmse_score: Number.NaN };

    expect(() => engine.render(mechanism, card, badProfile)).toThrow(PlaceholderTypeMismatchError);
  });

  it('throws PlaceholderTypeMismatchError when monthly_cost is a string', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const badCard: FactCard = {
      ...card,
      payload: {
        ...card.payload,
        monthly_cost_usd_estimate: 'expensive' as unknown as number,
      },
    };

    let caught: unknown;
    try {
      engine.render(coverage, badCard, baselineProfile);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PlaceholderTypeMismatchError);
    expect((caught as PlaceholderTypeMismatchError).placeholderKey).toBe('monthly_cost');
    expect((caught as PlaceholderTypeMismatchError).stepId).toBe('coverage');
  });

  it('throws PlaceholderTypeMismatchError when monthly_cost is negative', () => {
    const coverage = loadTemplates('neurology').find((template) => template.step_id === 'coverage') as Template;
    const badCard: FactCard = {
      ...card,
      payload: { ...card.payload, monthly_cost_usd_estimate: -10 },
    };

    expect(() => engine.render(coverage, badCard, baselineProfile)).toThrow(PlaceholderTypeMismatchError);
    expect(() => engine.render(coverage, badCard, baselineProfile)).toThrow(/non-negative/);
  });

  it('throws MissingSourceFieldError when drug_name is null (instead of empty string)', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incomplete: FactCard = {
      ...card,
      payload: { ...card.payload, drug_name: null as unknown as string },
    };

    expect(() => engine.render(opening, incomplete, baselineProfile)).toThrow(MissingSourceFieldError);
  });

  it('throws PlaceholderTypeMismatchError when alternative_drug is a number', () => {
    const monitoring = loadTemplates('neurology').find((template) => template.step_id === 'monitoring') as Template;
    const badCard: FactCard = {
      ...card,
      payload: { ...card.payload, alternative_drug: 42 as unknown as string },
    };

    let caught: unknown;
    try {
      engine.render(monitoring, badCard, baselineProfile);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PlaceholderTypeMismatchError);
    expect((caught as PlaceholderTypeMismatchError).placeholderKey).toBe('alternative_drug');
    expect((caught as PlaceholderTypeMismatchError).expectedType).toBe('alternative_drug');
    expect((caught as PlaceholderTypeMismatchError).stepId).toBe('monitoring');
  });

  it('preserves boundary happy path: legitimate integer MMSE renders', () => {
    const mechanism = loadTemplates('neurology').find((template) => template.step_id === 'mechanism') as Template;
    const text = engine.render(mechanism, card, { ...baselineProfile, mmse_score: 0 });
    expect(text).toContain('0');

    const text30 = engine.render(mechanism, card, { ...baselineProfile, mmse_score: 30 });
    expect(text30).toContain('30');
  });

  it('preserves happy path for memory_clinic variant', () => {
    const opening = loadTemplates('memory_clinic').find((template) => template.step_id === 'opening') as Template;
    const text = engine.render(opening, card, baselineProfile);
    expect(text).toContain('Lecanemab');
    expect(text).toMatch(/\[source=[a-z_]+\]$/);
  });
});

describe('TemplateEngine — error class shape (canonical @backend/errors)', () => {
  const engine = new TemplateEngine();

  it('MissingSourceFieldError carries stepId and fieldName properties', () => {
    const err = new MissingSourceFieldError('mechanism', 'payload.drug_name');
    expect(err).toBeInstanceOf(TemplateRenderError);
    expect(err).toBeInstanceOf(Error);
    expect(err.stepId).toBe('mechanism');
    expect(err.fieldName).toBe('payload.drug_name');
    expect(err.name).toBe('MissingSourceFieldError');
    expect(err.message).toContain('mechanism');
    expect(err.message).toContain('payload.drug_name');
  });

  it('PlaceholderTypeMismatchError carries placeholderKey, expectedType, stepId', () => {
    const err = new PlaceholderTypeMismatchError('coverage', 'monthly_cost', 'monthly_cost', 'detail here');
    expect(err).toBeInstanceOf(TemplateRenderError);
    expect(err.stepId).toBe('coverage');
    expect(err.placeholderKey).toBe('monthly_cost');
    expect(err.expectedType).toBe('monthly_cost');
    expect(err.message).toContain('coverage');
    expect(err.message).toContain('monthly_cost');
    expect(err.message).toContain('detail here');
  });

  it('errors importable from @backend/errors are the same instances as the renderer throws', () => {
    const opening = loadTemplates('neurology').find((template) => template.step_id === 'opening') as Template;
    const incomplete: FactCard = { ...card, payload: { ...card.payload, drug_name: '' } };

    try {
      engine.render(opening, incomplete, baselineProfile);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MissingSourceFieldError);
      // Same class identity (re-export is not a wrapper)
      expect(Object.getPrototypeOf(err as object).constructor).toBe(MissingSourceFieldError);
    }
  });
});