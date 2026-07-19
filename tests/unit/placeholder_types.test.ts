import { describe, expect, it } from 'vitest';
import {
  expectedFactCardField,
  PlaceholderType,
} from '@shared/placeholder_types';

const expectedMappings = {
  [PlaceholderType.DrugName]: 'payload.drug_name',
  [PlaceholderType.MmseScore]: 'payload.mmse_required',
  [PlaceholderType.MriFrequency]: 'payload.mri_monitoring.frequency',
  [PlaceholderType.CmsStatus]: 'cms_status',
  [PlaceholderType.MonthlyCost]: 'payload.monthly_cost_usd_estimate',
  [PlaceholderType.AlternativeDrug]: 'payload.alternative_drug',
  [PlaceholderType.Disclaimer]: 'payload.disclaimer',
};

describe('placeholder type evidence mapping', () => {
  it('defines exactly the seven supported placeholder types', () => {
    expect(Object.values(PlaceholderType)).toEqual([
      'drug_name',
      'mmse_score',
      'mri_freq',
      'cms_status',
      'monthly_cost',
      'alternative_drug',
      'disclaimer',
    ]);
  });

  it.each(Object.entries(expectedMappings))(
    'maps %s to fact-card field %s',
    (placeholderType, factCardField) => {
      expect(expectedFactCardField[placeholderType as PlaceholderType]).toBe(factCardField);
    },
  );

  it('has no unmapped or extra placeholder type', () => {
    expect(expectedFactCardField).toEqual(expectedMappings);
    expect(Object.keys(expectedFactCardField)).toHaveLength(7);
  });
});
