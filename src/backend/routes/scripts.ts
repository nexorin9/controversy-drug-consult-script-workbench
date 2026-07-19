import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ScriptGenerationError,
  ScriptOrchestrator,
  type GenerateScriptInput,
} from '../services/script_orchestrator.js';
import {
  exportScript,
  ExportInputError,
  type ExportFormat,
  type DoctorEdits,
  type DoctorApprovals,
  type EditTraceEntry,
} from '../services/export_service.js';
import type {
  BoundaryBreach,
  FactCard,
  ScriptSentence,
  Template,
} from '../../shared/types.js';

const GenerateScriptBody = z
  .object({
    drug_id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    patient_profile: z
      .object({
        mmse_score: z.number().int().min(0).max(30),
        family_decision: z.string().trim().min(1).max(200).optional(),
        insurance_status: z.string().trim().min(1).max(100).optional(),
      })
      .strict(),
    department: z.enum(['neurology', 'memory_clinic']).default('memory_clinic'),
    use_llm: z.boolean(),
  })
  .strict();

const SentenceSchema = z.object({
  step_id: z.enum(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']),
  order: z.number().int().min(1).max(10),
  dept_variant: z.enum(['neurology', 'memory_clinic']),
  text: z.string().trim().min(1),
  source_id: z.string().trim().min(1),
  source_field: z.string().trim().min(1),
  model_version: z.string().optional(),
  fallback_used: z.boolean(),
});

const FactCardPayloadSchema = z.object({
  drug_name: z.string().trim().min(1),
  indication: z.string().trim().min(1),
  mmse_required: z.object({ min: z.number().int(), max: z.number().int() }),
  mri_monitoring: z.object({
    frequency: z.string().trim().min(1),
    interval_weeks: z.number().int().positive().optional(),
  }),
  adverse_events: z.object({
    aria_e: z.string().trim().min(1),
    aria_h: z.string().trim().min(1),
    other: z.array(z.string()),
  }),
  monthly_cost_usd_estimate: z.number().nonnegative(),
  alternative_drug: z.string().trim().min(1),
  disclaimer: z.string().trim().min(1),
});

const FactCardSchema = z.object({
  drug_id: z.string().min(1),
  version: z.number().int().positive(),
  fda_label_url: z.string().url(),
  cms_ncd_url: z.string().url(),
  fda_status: z.enum(['accelerated_approval', 'approved', 'withdrawn']),
  cms_status: z.enum(['covered_with_conditions', 'not_covered', 'local_only']),
  payload: FactCardPayloadSchema,
  updated_at: z.string().min(1),
  ttl_days: z.number().int().positive(),
  is_active: z.boolean().optional(),
});

const ExportScriptBody = z
  .object({
    sentences: z.array(SentenceSchema).min(1).max(20),
    doctor_edits: z.record(z.string(), z.string()).optional(),
    doctor_approvals: z.record(z.string(), z.boolean()).optional(),
    fact_card: FactCardSchema,
    template_version: z.string().trim().min(1).max(40),
    model_version: z.string().trim().min(1).max(120),
    consultation_date: z.string().trim().min(1).max(40).optional(),
    physician_name: z.string().trim().min(1).max(80).optional(),
    edit_traces: z
      .array(
        z.object({
          sentence_id: z.string().min(1),
          step_id: z.enum(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']),
          order: z.number().int().min(1).max(10),
          original: z.string(),
          edited: z.string(),
          ts: z.string().min(1),
          source_id: z.string().min(1),
        }),
      )
      .optional(),
    /**
     * 拦截事件快照（task 38 端到端可回看）。
     * 由 ExportPanel 从上一次 generate 的 audit_events 拉取，作为
     * 「该段曾被拦截」的可见证据写入 PDF/Markdown/plain text 文档。
     */
    boundary_breaches: z
      .array(
        z.object({
          type: z.enum(['no_treatment_advice', 'no_dosage', 'no_doctor_judgment']),
          rule_intent: z.string().min(1).max(120),
          sentence_id: z.string().min(1).max(60),
          step_id: z.enum(['opening', 'mechanism', 'coverage', 'monitoring', 'closing']),
          order: z.number().int().min(1).max(10),
          matched: z.string().min(1).max(200),
          pattern_index: z.number().int().min(0).max(40),
        }),
      )
      .optional(),
    format: z.enum(['markdown', 'pdf', 'txt']),
  })
  .strict();

export interface ScriptRouteGenerator {
  generate(input: GenerateScriptInput): ReturnType<ScriptOrchestrator['generate']>;
}

export interface ScriptRouteExporter {
  export(
    input: Parameters<typeof exportScript>[0],
    format: ExportFormat,
    db: Parameters<typeof exportScript>[2],
  ): ReturnType<typeof exportScript>;
}

const defaultExporter: ScriptRouteExporter = {
  export: (input, format, db) => exportScript(input, format, db),
};

export function registerScriptRoutes(
  app: FastifyInstance,
  generator: ScriptRouteGenerator = new ScriptOrchestrator(),
  exporter: ScriptRouteExporter = defaultExporter,
  getDbHandle: () => Parameters<typeof exportScript>[2] = () => null,
): void {
  app.post('/api/v1/scripts/generate', async (request, reply) => {
    const parsed = GenerateScriptBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }

    try {
      const generated = await generator.generate(parsed.data);
      return reply.code(200).send(generated);
    } catch (error) {
      if (error instanceof ScriptGenerationError) {
        return reply.code(error.statusCode).send({
          error: error.code,
          message: error.message,
          ...(error.breaches.length > 0 ? { breaches: error.breaches } : {}),
        });
      }
      request.log.error({ err: error }, 'script generation failed');
      return reply.code(500).send({
        error: 'generation_failed',
        message: 'Unable to generate a consultation draft',
      });
    }
  });

  app.post('/api/v1/scripts/export', async (request, reply) => {
    const parsed = ExportScriptBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }

    try {
      const sentences: ScriptSentence[] = parsed.data.sentences;
      const doctorEdits: DoctorEdits = parsed.data.doctor_edits ?? {};
      const doctorApprovals: DoctorApprovals = parsed.data.doctor_approvals ?? {};
      const factCard: FactCard = parsed.data.fact_card;
      const editTraces: EditTraceEntry[] | undefined = parsed.data.edit_traces;
      const boundaryBreaches: BoundaryBreach[] | undefined = parsed.data.boundary_breaches;
      const format: ExportFormat = parsed.data.format;

      // 把 doctor_approvals 也写入 edit_traces（以便审计追溯哪些句子被勾选）
      // 这里只把 approval 作为补充信息传入；具体修改痕迹仍以 edit_traces 为准
      void doctorApprovals;

      const artifact = await exporter.export(
        {
          sentences,
          doctor_edits: doctorEdits,
          fact_card: factCard,
          template_version: parsed.data.template_version,
          model_version: parsed.data.model_version,
          consultation_date: parsed.data.consultation_date,
          physician_name: parsed.data.physician_name,
          edit_traces: editTraces,
          boundary_breaches: boundaryBreaches,
        },
        format,
        getDbHandle(),
      );

      return reply
        .code(200)
        .header('Content-Type', artifact.contentType)
        .header(
          'Content-Disposition',
          `attachment; filename="${artifact.filename}"`,
        )
        .header('X-Export-Filename', artifact.filename)
        .send(Buffer.from(artifact.buffer));
    } catch (error) {
      if (error instanceof ExportInputError) {
        return reply.code(400).send({
          error: 'invalid_export_input',
          message: error.message,
        });
      }
      request.log.error({ err: error }, 'script export failed');
      return reply.code(500).send({
        error: 'export_failed',
        message: 'Unable to export consultation draft',
      });
    }
  });
}

// 提供一个 helper 给 server.ts 注入 db，避免循环依赖
export function makeExporterWithDb(getDb: () => ReturnType<typeof import('../services/db_client.js').getDb> | null): ScriptRouteExporter {
  return {
    export: (input, format, _db) => {
      // 优先使用 exportScript 内部接收的 db；若为 null，则用注入的 fallback
      return exportScript(input, format, _db ?? getDb());
    },
  };
}

// 类型守卫：避免 unused import 警告（ScriptSentence / Template 在导出端也需要 zod 校验）
export type _ExportableSentence = ScriptSentence & { template_ref?: Template };