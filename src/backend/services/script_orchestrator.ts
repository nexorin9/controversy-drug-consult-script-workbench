import type { Database } from 'better-sqlite3';
import { CardStore } from './card_store.js';
import { getDb } from './db_client.js';
import { LlmAdapter } from './llm_adapter.js';
import { TemplateEngine } from './template_engine.js';
import { check as checkBoundary } from './boundary_guard.js';
import type {
  BoundaryBreach,
  DepartmentVariant,
  LlmGenerateResult,
  PatientProfile,
  ScriptSentence,
  StoredFactCard,
} from '../../shared/types.js';

export interface GenerateScriptInput {
  drug_id: string;
  patient_profile: PatientProfile;
  department?: DepartmentVariant;
  use_llm: boolean;
}

export interface DoctorEditRecord {
  sentence_id: string;
  original: string;
  edited: string;
  ts: string;
}

/**
 * Complete output of the generation pipeline. Doctor edits are intentionally
 * empty at generation time and are populated only by the review UI.
 */
export interface ScriptBundle {
  drug_id: string;
  fact_card_version: number;
  model_version: string;
  fallback_used: boolean;
  attempts: number;
  sentences: ScriptSentence[];
  doctor_edits: DoctorEditRecord[];
  breach_count: number;
}

/** @deprecated Use ScriptBundle. */
export type GeneratedScript = ScriptBundle;

export class ScriptGenerationError extends Error {
  public constructor(
    message: string,
    public readonly code: 'card_not_found' | 'card_expired' | 'boundary_breach' | 'generation_failed',
    public readonly statusCode: number,
    public readonly breaches: BoundaryBreach[] = [],
  ) {
    super(message);
    this.name = 'ScriptGenerationError';
  }
}

interface CardReader {
  getById(drugId: string): StoredFactCard | null;
}

interface TemplateRenderer {
  renderDepartment(
    department: DepartmentVariant,
    factCard: StoredFactCard,
    patientProfile: PatientProfile,
  ): unknown[];
}

interface DraftGenerator {
  generate(input: {
    factCard: StoredFactCard;
    patientProfile: PatientProfile;
    department: DepartmentVariant;
    use_llm: boolean;
  }): Promise<LlmGenerateResult>;
}

export interface ScriptOrchestratorOptions {
  db?: Database;
  cardStore?: CardReader;
  templateEngine?: TemplateRenderer;
  llmAdapter?: DraftGenerator;
  boundaryCheck?: typeof checkBoundary;
}

/**
 * Generates a five-section, evidence-linked consultation draft. Templates are
 * rendered first so missing source fields fail before an optional LLM call.
 */
export class ScriptOrchestrator {
  private readonly db: Database;
  private readonly cardStore: CardReader;
  private readonly templateEngine: TemplateRenderer;
  private readonly llmAdapter: DraftGenerator;
  private readonly boundaryCheck: typeof checkBoundary;

  public constructor(options: ScriptOrchestratorOptions = {}) {
    this.db = options.db ?? getDb();
    this.cardStore = options.cardStore ?? new CardStore(this.db);
    this.templateEngine = options.templateEngine ?? new TemplateEngine();
    this.llmAdapter = options.llmAdapter ?? new LlmAdapter();
    this.boundaryCheck = options.boundaryCheck ?? checkBoundary;
  }

  public async generate(input: GenerateScriptInput): Promise<GeneratedScript> {
    const department = input.department ?? 'memory_clinic';
    const card = this.cardStore.getById(input.drug_id);
    if (card === null) {
      const error = new ScriptGenerationError(
        `Fact card not found: ${input.drug_id}`,
        'card_not_found',
        404,
      );
      this.writeFailureAudit(input.drug_id, error);
      throw error;
    }
    if (card.isExpired) {
      const error = new ScriptGenerationError(
        `Fact card is expired and requires review: ${input.drug_id}`,
        'card_expired',
        409,
      );
      this.writeFailureAudit(input.drug_id, error);
      throw error;
    }

    try {
      // Validate all five source-backed template sections even when LLM is enabled.
      const rendered = this.templateEngine.renderDepartment(
        department,
        card,
        input.patient_profile,
      );
      if (rendered.length !== 5) {
        throw new Error(`Expected 5 template sections, received ${rendered.length}`);
      }

      const draft = await this.llmAdapter.generate({
        factCard: card,
        patientProfile: input.patient_profile,
        department,
        use_llm: input.use_llm,
      });
      if (draft.sentences.length !== 5) {
        throw new Error(`Expected 5 generated sections, received ${draft.sentences.length}`);
      }
      if (draft.fallback_used && input.use_llm) {
        this.writeAudit('llm_fallback', card.drug_id, {
          attempts: draft.attempts,
          model_version: draft.model_version,
        });
      }

      const boundary = this.boundaryCheck(draft.sentences, {
        db: this.db,
        drugId: card.drug_id,
      });
      if (!boundary.clean) {
        throw new ScriptGenerationError(
          'Generated draft crossed a mandatory communication boundary',
          'boundary_breach',
          422,
          boundary.breaches,
        );
      }

      return {
        drug_id: card.drug_id,
        fact_card_version: card.version,
        model_version: draft.model_version,
        fallback_used: draft.fallback_used,
        attempts: draft.attempts,
        sentences: draft.sentences,
        doctor_edits: [],
        breach_count: boundary.breaches.length,
      };
    } catch (error) {
      if (error instanceof ScriptGenerationError) throw error;
      this.writeFailureAudit(card.drug_id, error);
      throw new ScriptGenerationError(
        error instanceof Error ? error.message : 'Script generation failed',
        'generation_failed',
        500,
      );
    }
  }

  private writeFailureAudit(drugId: string, error: unknown): void {
    this.writeAudit('generation_failed', drugId, {
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ScriptGenerationError ? { code: error.code } : {}),
    });
  }

  private writeAudit(eventType: string, drugId: string, detail: Record<string, unknown>): void {
    try {
      this.db.prepare(
        `INSERT INTO audit_events (ts, event_type, drug_id, sentence_id, actor, detail)
         VALUES (?, ?, ?, NULL, 'script_orchestrator', ?)`,
      ).run(
        new Date().toISOString(),
        eventType,
        drugId,
        JSON.stringify(detail),
      );
    } catch {
      // The original pipeline error remains the actionable failure.
    }
  }
}
