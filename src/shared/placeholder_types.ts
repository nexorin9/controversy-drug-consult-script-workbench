export enum PlaceholderType {
  DrugName = 'drug_name',
  MmseScore = 'mmse_score',
  MriFrequency = 'mri_freq',
  CmsStatus = 'cms_status',
  MonthlyCost = 'monthly_cost',
  AlternativeDrug = 'alternative_drug',
  Disclaimer = 'disclaimer',
}

/**
 * Evidence field used when a placeholder is rendered into a consultation sentence.
 * Patient MMSE scores are supported by the eligibility range on the fact card.
 */
export const expectedFactCardField: Readonly<Record<PlaceholderType, string>> = {
  [PlaceholderType.DrugName]: 'payload.drug_name',
  [PlaceholderType.MmseScore]: 'payload.mmse_required',
  [PlaceholderType.MriFrequency]: 'payload.mri_monitoring.frequency',
  [PlaceholderType.CmsStatus]: 'cms_status',
  [PlaceholderType.MonthlyCost]: 'payload.monthly_cost_usd_estimate',
  [PlaceholderType.AlternativeDrug]: 'payload.alternative_drug',
  [PlaceholderType.Disclaimer]: 'payload.disclaimer',
};
