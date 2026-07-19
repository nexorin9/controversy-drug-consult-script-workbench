/**
 * 患者 fixture 单测（task 39）：
 *   - 3 张脱敏画像（early_ad / mid_ad / family_decision_no）
 *   - 全部通过 PatientFixtureSchema 校验（含 MMSE 边界、家庭决策枚举、医保身份枚举）
 *   - 故意构造的非法 fixture 触发对应错误（MMSE 越界、family_decision 非法、
 *     insurance_status 非法、id 不规范、缺失必填字段）
 *   - 校验覆盖三档 MMSE 区间（轻度 / 中度 / 临界）+ 三类决策（shared /
 *     family_decides / patient_decides）+ 两类科室（memory_clinic / neurology）
 *   - 校验所有 PII 字段使用 `<EXAMPLE_*>` 占位符，不混入真实姓名 / 身份证号 /
 *     住院号等可识别标识
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PatientFixtureSchema,
  PatientProfileSchema,
  validatePatientFixture,
} from '@shared/schemas';

const PATIENT_FILES = ['early_ad', 'mid_ad', 'family_decision_no'] as const;

function loadFixture(id: string) {
  return JSON.parse(
    readFileSync(resolve(process.cwd(), 'fixtures', 'patients', `${id}.json`), 'utf8'),
  );
}

describe('patient fixtures · file shape and Zod validation', () => {
  it.each(PATIENT_FILES)('loads and validates %s.json via PatientFixtureSchema', (id) => {
    const raw = loadFixture(id);
    const parsed = validatePatientFixture(raw);
    expect(parsed.id).toBe(id);
    expect(parsed.mmse_score).toBeGreaterThanOrEqual(0);
    expect(parsed.mmse_score).toBeLessThanOrEqual(30);
    expect(['shared', 'family_decides', 'patient_decides']).toContain(parsed.family_decision);
    expect([
      'covered_with_conditions',
      'not_covered',
      'local_only',
      'self_pay',
    ]).toContain(parsed.insurance_status);
    expect(['neurology', 'memory_clinic']).toContain(parsed.department);
  });

  it('uses <EXAMPLE_*> placeholders for patient_name and medical_record_number', () => {
    for (const id of PATIENT_FILES) {
      const parsed = validatePatientFixture(loadFixture(id));
      expect(parsed.patient_name.startsWith('<EXAMPLE_')).toBe(true);
      expect(parsed.medical_record_number.startsWith('<EXAMPLE_')).toBe(true);
    }
  });

  it('covers three MMSE bands: early (>20) / mid (10-20) / borderline (>25)', () => {
    const early = validatePatientFixture(loadFixture('early_ad'));
    const mid = validatePatientFixture(loadFixture('mid_ad'));
    const borderline = validatePatientFixture(loadFixture('family_decision_no'));

    expect(early.mmse_score).toBeGreaterThan(20);
    expect(mid.mmse_score).toBeGreaterThanOrEqual(10);
    expect(mid.mmse_score).toBeLessThanOrEqual(20);
    expect(borderline.mmse_score).toBeGreaterThan(25);
  });

  it('covers three distinct family_decision values across fixtures', () => {
    const decisions = new Set(
      PATIENT_FILES.map((id) => validatePatientFixture(loadFixture(id)).family_decision),
    );
    expect(decisions.size).toBe(3);
  });

  it('covers at least two distinct department variants', () => {
    const departments = new Set(
      PATIENT_FILES.map((id) => validatePatientFixture(loadFixture(id)).department),
    );
    expect(departments.size).toBeGreaterThanOrEqual(2);
  });
});

describe('PatientFixtureSchema · rejection paths', () => {
  it('rejects mmse_score > 30', () => {
    const fixture = { ...loadFixture('early_ad'), mmse_score: 31 };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/mmse_score/);
  });

  it('rejects negative mmse_score', () => {
    const fixture = { ...loadFixture('early_ad'), mmse_score: -1 };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/mmse_score/);
  });

  it('rejects non-integer mmse_score', () => {
    const fixture = { ...loadFixture('early_ad'), mmse_score: 22.5 };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/mmse_score/);
  });

  it('rejects unknown family_decision value', () => {
    const fixture = { ...loadFixture('early_ad'), family_decision: 'doctor_decides' };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/family_decision/);
  });

  it('rejects unknown insurance_status value', () => {
    const fixture = { ...loadFixture('early_ad'), insurance_status: 'unknown' };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/insurance_status/);
  });

  it('rejects unknown department', () => {
    const fixture = { ...loadFixture('early_ad'), department: 'cardiology' };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/department/);
  });

  it('rejects uppercase id (must be snake_case lowercase)', () => {
    const fixture = { ...loadFixture('early_ad'), id: 'Early_AD' };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow(/id/);
  });

  it('rejects missing required mmse_score', () => {
    const fixture = loadFixture('early_ad');
    const { mmse_score: _omit, ...rest } = fixture;
    expect(() => PatientFixtureSchema.parse(rest)).toThrow(/mmse_score/);
  });

  it('rejects extra unknown field (strict mode)', () => {
    const fixture = { ...loadFixture('early_ad'), real_ssn: '310000000000000000' };
    expect(() => PatientFixtureSchema.parse(fixture)).toThrow();
  });
});

describe('PatientProfileSchema · runtime profile subset', () => {
  it('accepts a minimal profile {mmse_score: 22}', () => {
    const profile = PatientProfileSchema.parse({ mmse_score: 22 });
    expect(profile.mmse_score).toBe(22);
    expect(profile.family_decision).toBeUndefined();
    expect(profile.insurance_status).toBeUndefined();
  });

  it('accepts a fully populated profile', () => {
    const profile = PatientProfileSchema.parse({
      mmse_score: 22,
      family_decision: 'shared',
      insurance_status: 'covered_with_conditions',
    });
    expect(profile).toEqual({
      mmse_score: 22,
      family_decision: 'shared',
      insurance_status: 'covered_with_conditions',
    });
  });

  it('rejects out-of-range mmse_score', () => {
    expect(() => PatientProfileSchema.parse({ mmse_score: -3 })).toThrow();
    expect(() => PatientProfileSchema.parse({ mmse_score: 31 })).toThrow();
  });

  it('rejects unrecognised family_decision', () => {
    expect(() =>
      PatientProfileSchema.parse({ mmse_score: 22, family_decision: 'court_decides' }),
    ).toThrow();
  });
});
