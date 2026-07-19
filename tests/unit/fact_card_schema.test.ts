import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FactCardSchema, validateVersionIncrement } from '@shared/schemas';
import type { FactCard } from '@shared/types';

const cardsDir = resolve(process.cwd(), 'fixtures', 'cards');
const fixtureNames = ['lecanemab', 'donanemab', 'aducanumab', 'memantine'] as const;

function readFixture(name: (typeof fixtureNames)[number]): FactCard {
  return JSON.parse(readFileSync(join(cardsDir, `${name}.json`), 'utf8')) as FactCard;
}

describe('FactCardSchema', () => {
  it.each(fixtureNames)('accepts the %s public fact-card fixture', (name) => {
    const fixture = readFixture(name);

    expect(FactCardSchema.parse(fixture)).toEqual(fixture);
  });

  it.each([
    ['drug_id', 'drug_id'],
    ['version', 'version'],
    ['source URL', 'fda_label_url'],
    ['payload', 'payload'],
  ] as const)('rejects a card missing the required %s field', (_label, field) => {
    const fixture = readFixture('lecanemab');
    const invalid = { ...fixture } as Record<string, unknown>;
    delete invalid[field];

    expect(FactCardSchema.safeParse(invalid).success).toBe(false);
  });

  it.each([
    'ftp://example.test/label.pdf',
    'javascript:alert(1)',
    '/relative/label.pdf',
    'not-a-url',
  ])('rejects a non-HTTP(S) source URL: %s', (url) => {
    const fixture = readFixture('lecanemab');
    const result = FactCardSchema.safeParse({ ...fixture, fda_label_url: url });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path[0] === 'fda_label_url')).toBe(true);
    }
  });

  it('keeps the seven typed template bindings in the payload and card contract', () => {
    const fixture = FactCardSchema.parse(readFixture('lecanemab'));

    expect({
      drug_name: fixture.payload.drug_name,
      mmse_score: fixture.payload.mmse_required.min,
      mri_freq: fixture.payload.mri_monitoring.frequency,
      cms_status: fixture.cms_status,
      monthly_cost: fixture.payload.monthly_cost_usd_estimate,
      alternative_drug: fixture.payload.alternative_drug,
      disclaimer: fixture.payload.disclaimer,
    }).toEqual(expect.objectContaining({
      drug_name: expect.any(String),
      mmse_score: expect.any(Number),
      mri_freq: expect.any(String),
      cms_status: expect.any(String),
      monthly_cost: expect.any(Number),
      alternative_drug: expect.any(String),
      disclaimer: expect.any(String),
    }));
  });
});

describe('validateVersionIncrement', () => {
  it('accepts the first version and a strictly newer version', () => {
    expect(validateVersionIncrement(1, null)).toBe(1);
    expect(validateVersionIncrement(2, 1)).toBe(2);
  });

  it.each([
    [1, 1],
    [1, 2],
    [2, 3],
  ])('rejects next version %i when current version is %i', (nextVersion, previousVersion) => {
    expect(() => validateVersionIncrement(nextVersion, previousVersion)).toThrow(
      /version must increase/i,
    );
  });
});
