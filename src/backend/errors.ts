/**
 * Shared error types for the consultation script workbench backend.
 *
 * Centralising these in `@backend/errors` lets every service (template
 * engine, LLM adapter, boundary guard, script orchestrator, route layer)
 * throw the same class — so consumers can `instanceof` discriminate without
 * importing from a single implementation file.
 *
 * Conventions:
 *   - Each error carries enough context for both UI red-frame localisation
 *     and audit logging (e.g. `stepId`, `fieldName`).
 *   - Error names are explicit strings; `Error.toString()` and JSON
 *     serialisation both surface the discriminator.
 *   - No error here produces clinical recommendations, dosages, or acts as
 *     a doctor — they describe failures in the scaffolding pipeline only.
 */

/**
 * Base class for template-rendering failures.
 *
 * Subclasses (and direct throws) communicate "the template could not be
 * safely rendered into an evidence-backed sentence". `stepId` points at the
 * template section that failed so the UI can localise a red frame.
 */
export class TemplateRenderError extends Error {
  public readonly stepId: string;

  public constructor(message: string, stepId = 'unknown') {
    super(message);
    this.name = 'TemplateRenderError';
    this.stepId = stepId;
    // Preserve prototype chain across ESM/CJS interop when consumers
    // downcast via `instanceof` after JSON round-tripping.
    Object.setPrototypeOf(this, TemplateRenderError.prototype);
  }
}

/**
 * Raised when a template's `required_source_field` cannot be resolved
 * against the supplied fact card.
 *
 * The renderer treats this distinctly from other render errors because
 * missing source data means the sentence would lose its evidence backlink —
 * the whole point of the workbench is to refuse that.
 */
export class MissingSourceFieldError extends TemplateRenderError {
  public readonly fieldName: string;

  public constructor(stepId: string, fieldName: string) {
    super(
      `Template ${stepId} requires source field ${fieldName} but it is missing or empty on the fact card`,
      stepId,
    );
    this.name = 'MissingSourceFieldError';
    this.fieldName = fieldName;
    Object.setPrototypeOf(this, MissingSourceFieldError.prototype);
  }
}

/**
 * Raised when a template declares a placeholder whose runtime value does
 * not match the placeholder type's contract (e.g. `monthly_cost` must be a
 * non-negative number, `mmse_score` must be an integer 0–30).
 *
 * Distinct from `MissingSourceFieldError`: the source data is present but
 * the wrong shape, so the renderer can't safely substitute it into the
 * sentence without misrepresenting facts.
 */
export class PlaceholderTypeMismatchError extends TemplateRenderError {
  public readonly placeholderKey: string;
  public readonly expectedType: string;

  public constructor(stepId: string, placeholderKey: string, expectedType: string, detail: string) {
    super(
      `Template ${stepId} placeholder ${placeholderKey} (${expectedType}) failed runtime type check: ${detail}`,
      stepId,
    );
    this.name = 'PlaceholderTypeMismatchError';
    this.placeholderKey = placeholderKey;
    this.expectedType = expectedType;
    Object.setPrototypeOf(this, PlaceholderTypeMismatchError.prototype);
  }
}

/**
 * Raised when the boundary guard (M6) flags one or more generated sentences
 * as crossing a mandatory communication boundary. The workbench philosophy:
 *
 *   - The system must never silently produce 诊疗建议 / 剂量 / 替医生判定 lines.
 *   - Every breach must be auditable (audit_events table) and surface-able
 *     to the SPA with red-frame localisation.
 *   - HTTP 422 is the canonical "unprocessable due to business policy"
 *     status — distinct from 400 (malformed input) and 500 (downstream
 *     failure). See task 36 wiring in `src/backend/server.ts`.
 *
 * Carries the full `breaches` array so the Fastify `setErrorHandler` can
 * echo it back in the response body without an extra lookup. The shape is
 * identical to what `boundary_guard.check()` returns, so the SPA can
 * re-render `BoundaryWarning` and apply per-sentence `is-breach` red
 * frames without further translation.
 */
import type { BoundaryBreach } from '../shared/types.js';

export class BoundaryBreachError extends Error {
  public readonly breaches: BoundaryBreach[];
  /** HTTP status code: 422 Unprocessable Entity. Public for tests / route layer. */
  public readonly statusCode: 422 = 422;
  /** Discriminator returned in the response body's `error` field. */
  public readonly errorCode: 'boundary_breach' = 'boundary_breach';

  public constructor(
    breaches: BoundaryBreach[],
    message = 'Generated draft crossed a mandatory communication boundary',
  ) {
    super(message);
    this.name = 'BoundaryBreachError';
    this.breaches = breaches;
    // Preserve prototype chain across ESM/CJS interop when consumers
    // downcast via `instanceof` after JSON round-tripping.
    Object.setPrototypeOf(this, BoundaryBreachError.prototype);
  }

  /** Convenience guard used by the Fastify `setErrorHandler`. */
  public static isBoundaryBreachError(value: unknown): value is BoundaryBreachError {
    return value instanceof BoundaryBreachError;
  }
}