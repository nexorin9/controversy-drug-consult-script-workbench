import { z } from 'zod';

export const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => value.startsWith('http://') || value.startsWith('https://'), {
    message: 'URL must use http or https',
  });

export const FactCardPayloadSchema = z
  .object({
    drug_name: z.string().min(1),
    indication: z.string().min(1),
    mmse_required: z
      .object({
        min: z.number().int().min(0).max(30),
        max: z.number().int().min(0).max(30),
      })
      .strict()
      .refine(({ min, max }) => min <= max, {
        message: 'mmse_required.min must be <= max',
      }),
    mri_monitoring: z
      .object({
        frequency: z.string().min(1),
        interval_weeks: z.number().int().positive().optional(),
      })
      .strict(),
    adverse_events: z
      .object({
        aria_e: z.string().min(1),
        aria_h: z.string().min(1),
        other: z.array(z.string().min(1)),
      })
      .strict(),
    monthly_cost_usd_estimate: z.number().finite().nonnegative(),
    alternative_drug: z.string().min(1),
    disclaimer: z.string().min(1),
  })
  .strict();

export const FactCardSchema = z
  .object({
    drug_id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    version: z.number().int().positive(),
    fda_label_url: HttpUrlSchema,
    cms_ncd_url: HttpUrlSchema,
    fda_status: z.enum(['accelerated_approval', 'approved', 'withdrawn']),
    cms_status: z.enum(['covered_with_conditions', 'not_covered', 'local_only']),
    payload: FactCardPayloadSchema,
    updated_at: z.string().datetime({ offset: true }),
    ttl_days: z.number().int().positive(),
    is_active: z.boolean().optional(),
  })
  .strict();

export const VersionIncrementSchema = z
  .object({
    previousVersion: z.number().int().positive().nullable(),
    nextVersion: z.number().int().positive(),
  })
  .refine(
    ({ previousVersion, nextVersion }) => previousVersion === null || nextVersion > previousVersion,
    {
      message: 'Fact card version must increase',
      path: ['nextVersion'],
    },
  );

/**
 * Validates a new immutable fact-card revision against the latest stored revision.
 * `null` means the drug has no stored revision yet.
 */
export function validateVersionIncrement(nextVersion: number, previousVersion: number | null): number {
  return VersionIncrementSchema.parse({ previousVersion, nextVersion }).nextVersion;
}

// =====================================================================
// Patient profile schemas (task 39)
//
//  - PatientProfileSchema: 运行时患者画像，与脚本生成器/编辑器共用；
//                          mmse_score ∈ [0, 30]，其余字段受控枚举。
//  - PatientFixtureSchema: 离线 fixture 形态，在 PatientProfile 之上加
//                          id / label / department / 脱敏占位字段，
//                          便于 e2e 与 baseline 测试加载与复现。
//
// 所有患者字段名 / 枚举值与英文脚本无关（仍以英文作为 fixture 文件字段
// 保持一致），中文 label 仅用于人读。
// =====================================================================

export const FamilyDecisionSchema = z.enum([
  'shared',
  'family_decides',
  'patient_decides',
]);

export const InsuranceStatusSchema = z.enum([
  'covered_with_conditions',
  'not_covered',
  'local_only',
  'self_pay',
]);

export const PatientProfileSchema = z
  .object({
    mmse_score: z.number().int().min(0).max(30),
    family_decision: FamilyDecisionSchema.optional(),
    insurance_status: InsuranceStatusSchema.optional(),
  })
  .strict();

export const PatientFixtureSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/, {
      message: 'fixture id must be snake_case starting with a letter',
    }),
    label: z.string().min(1),
    mmse_score: z.number().int().min(0).max(30),
    family_decision: FamilyDecisionSchema,
    insurance_status: InsuranceStatusSchema,
    department: z.enum(['neurology', 'memory_clinic']),
    patient_name: z.string().min(1),
    medical_record_number: z.string().min(1),
  })
  .strict();

export function validatePatientProfile(profile: unknown) {
  return PatientProfileSchema.parse(profile);
}

export function validatePatientFixture(fixture: unknown) {
  return PatientFixtureSchema.parse(fixture);
}

export type FactCardSchemaInput = z.input<typeof FactCardSchema>;
export type FactCardSchemaOutput = z.output<typeof FactCardSchema>;
export type PatientProfileInput = z.input<typeof PatientProfileSchema>;
export type PatientFixtureInput = z.input<typeof PatientFixtureSchema>;
