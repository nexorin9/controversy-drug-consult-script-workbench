# Controversial Drug Patient Communication Script Workbench

> An offline scaffold for outpatient and memory-clinic physicians: in 30 seconds, generate a patient communication script from fact cards, templates, and a local LLM draft, with every sentence linked back to supporting evidence. It strictly enforces **no diagnostic or treatment advice, no dosage information, and no decisions on behalf of physicians**. Exportable text for signature is produced only after a physician reviews, selects, or edits every sentence.

---

## Project Overview

When communicating informed-consent information to patients and families about expensive and highly controversial biologics for conditions such as Alzheimer's disease—including antibody therapies such as lecanemab and donanemab—outpatient physicians often face two challenges:

- **Materials are scattered across multiple sources**: FDA labels, the CMS National Coverage Determination (NCD), MMSE score thresholds, MRI monitoring frequency, ARIA-E/ARIA-H adverse reactions, monthly cost estimates, and alternatives may be spread across 5–8 documents, making omissions and inaccuracies more likely during verbal communication.
- **Boundaries are unclear**: Clinical guidelines provide only suggested wording. Decisions such as whether an antibody therapy should be used, when it should be stopped, and how adverse effects should be managed require a physician's patient-specific judgment. General-purpose LLM assistants can easily cross the boundary by producing directive language such as “we recommend taking this medication” or suggesting a dosage.

This workbench provides a three-layer scaffold consisting of **fact cards, a five-section conversation template, and a local LLM draft**:

1. **Fact cards**: Four built-in, de-identified controversial-drug cards (lecanemab / donanemab / aducanumab / memantine) containing key fields from FDA labels and the CMS NCD. Every item includes a clickable official URL.
2. **Five-section conversation templates**: Preset variants for neurology and memory clinics, covering the opening, mechanism, reimbursement, monitoring, and closing.
3. **Local LLM draft**: Optionally calls a local Ollama model such as `qwen2.5:7b`. A prompt with five mandatory sections generates the draft, **requiring every sentence to end with an evidence backlink in the form `[source=N]`**, while three regex-based safeguards block out-of-bounds wording.

Physicians **review, select, or edit each sentence** within the scaffold. Every edit is recorded with a timestamp, the original sentence → revised sentence, and an SM3 digest. The final signable text can be exported as Markdown, PDF, or plain text. The PDF includes an evidence-backlink QR code for each sentence and an SM3 digest in the footer, providing evidence for medical-affairs spot checks.

---

## Use Cases and Target Roles

| Role | Trigger | Pain Point | What the Workbench Provides |
|------|---------|------------|-----------------------------|
| **Neurology / memory-clinic physician** | First discussion with a patient and family about an expensive antibody therapy | Must cover five major information areas accurately during a 30–60 minute conversation | Generate a scaffold in 30 seconds → review and edit each sentence → export signable text |
| **Attending physician in a memory clinic** | A family-led decision where the physician must remain neutral | LLMs may cross the boundary by generating directive language such as “you should take this medication” | Three regex-based safeguards block treatment advice, dosage information, and decisions on behalf of the physician |
| **Memory-clinic multidisciplinary consultation team** | Multiple physicians jointly review the same communication text | Difficult to trace who changed which sentence | Every edit includes a timestamp, the original sentence → revised sentence, and an SM3 digest |
| **Medical Affairs Department / Medical Records Department** | Reviewing blocked events during a spot check or internal audit | Difficult to prove that out-of-bounds LLM output was blocked by boundary safeguards | The `audit_events` table stores every blocked event and supports queries by `drug_id` / `type` |

---

## Key Capabilities

- **L0 offline operation**: No connection to HIS / EMR / prescription workflows / real-time insurance interfaces / third-party accounts. Patient profiles remain only in the browser's IndexedDB and are never sent to the backend.
- **Mandatory evidence backlinks**: Every scaffold sentence ends with `[source=N]`, rendered as a clickable link to the source URL for the corresponding field in the fact card (FDA label / CMS NCD).
- **Mandatory boundary safeguards**: Three regex-based checks block treatment advice, dosage information, and decisions on behalf of physicians. A match is written to the `audit_events` table and raises `BoundaryBreachError` → HTTP 422.
- **Sentence-by-sentence physician review and editing**: There is no “sign all” button. Exported text displays the edit history (original sentence → revised sentence @ HH:mm:ss).
- **Three export formats**: Markdown (for pasting into progress notes) / PDF (with an evidence QR code per sentence and an SM3 digest) / plain text (for pasting into any system).
- **Optional local LLM**: If Ollama is not enabled, the system automatically falls back to template-only rendering and marks `fallback_used=true`.
- **Semi-automated fact-card synchronization**: `scripts/sync_cards.py` fetches the latest labels from the public FDA Drugs@FDA API and writes them to `fixtures/cards/` (mock mode can be disabled).

---

## Quick Start

### Requirements

- **Node.js ≥ 20**
- **npm ≥ 10**
- **Ollama** (optional): local LLM service; the default model is `qwen2.5:7b`
  - Installation: see <https://ollama.com/download>
  - Pull the model before first use: `ollama pull qwen2.5:7b`
  - The application also works without Ollama and automatically falls back to template-only rendering

### Installation

```bash
cd controversy-drug-consult-script-workbench
npm install
```

### Configuration (Optional)

```bash
cp .env.example .env
# Modify OLLAMA_URL / BFF_API_KEY / DB_PATH / TTL_DAYS / MODEL_NAME as needed
```

The default configuration works out of the box without any environment variables.

### Start in Development Mode

```bash
# Start the Vite frontend (5173) and Fastify BFF (3000) together
npm run dev

# Frontend only (if starting the BFF manually)
npm run dev:frontend

# Backend only
npm run dev:backend
```

Open <http://localhost:5173> in a browser. The application opens on the drug-selection page by default.

### 30-Second Demo Flow

1. Click the **lecanemab** card on the drug-selection page.
2. Enter the following on the patient-profile page:
   - MMSE: `22` (mild Alzheimer's disease)
   - Family participates in the decision: ☑
   - Insurance status: ☑ Medicare
   - Department: Neurology
3. Click “Next” to open the editor → the five-section scaffold is rendered.
4. Click `[source=N]` at the end of any sentence to open the relevant FDA label / CMS NCD.
5. Select or edit any sentence.
6. Open the export page, select **PDF**, and download the file.
7. Scan the QR code beneath any sentence in the PDF with a phone → the original URL opens.

### End-to-End Verification

```bash
npm test               # Unit + integration tests (vitest)
npm run test:e2e       # Playwright end-to-end tests (start services with npm run dev first)
npm run typecheck      # TypeScript strict-mode type checking
npm run lint           # ESLint
```

### Deployment

The application supports **three deployment modes**:

#### Option A: Local `npm run dev` (Development and Integration)

```bash
npm install
cp .env.example .env       # Optional: customize OLLAMA_URL / BFF_API_KEY, etc.
npm run dev                # concurrently starts Vite (5173) + Fastify BFF (3000)
```

Open http://localhost:5173. Vite proxies `/api/*` to `http://127.0.0.1:3000`.

#### Option B: `bash scripts/demo.sh --mode=local` (One-Command Demo)

Recommended for a **first-time trial** or a **sandbox environment**; it works without Docker or Ollama:

```bash
bash scripts/demo.sh --mode=local
# Equivalent to: automatically start mock Ollama + npm run dev + wait for /health 200 + print browser instructions
# Stop: bash scripts/demo.sh --mode=stop
```

After startup, the console displays the 30-second demo flow (select lecanemab → MMSE=22 → editor → export PDF).

#### Option C: One-Command Docker Compose Startup (Including an Ollama Sidecar)

The images include the Fastify BFF (3000), the SPA hosted with Vite preview (5173), and Ollama (11434).
SQLite data and audit logs are stored in the `./data` volume, while Ollama model weights are stored in the `ollama-data` volume.

```bash
bash scripts/demo.sh --mode=docker   # Or: docker compose up --build
# In another terminal, pull the model (required on first use; subsequent starts reuse the cached volume):
docker compose exec ollama ollama pull qwen2.5:7b
# Open http://localhost:5173 in a browser
```

Common maintenance commands:

```bash
docker compose ps                  # View the health status of both services
docker compose logs -f backend     # View BFF logs
docker compose logs -f ollama      # View Ollama logs
docker compose down                # Stop services (preserve volume / data)
docker compose down -v             # Stop services and remove the Ollama model cache
```

Environment variables can be overridden through `.env` in the project root or with `docker compose --env-file`:

| Variable | Default | Description |
|----------|---------|-------------|
| `OLLAMA_URL` | `http://ollama:11434` (Compose) / `http://127.0.0.1:11434` (local dev) | LLM sidecar address |
| `MODEL_NAME` | `qwen2.5:7b` | Ollama model name |
| `BFF_API_KEY` | Empty (automatically allowed in dev mode) | When enabled, enforces X-API-Key validation (HMAC signature or X-API-Key) |
| `BFF_CORS_ORIGIN` | `true` | Allowed CORS origin; restrict this to a specific domain in production |
| `DB_PATH` | `./data/workbench.db` (local) / `/app/data/workbench.db` (Compose) | SQLite file path |
| `TTL_DAYS` | `180` | Fact-card validity period |
| `LOG_LEVEL` | `info` | Fastify log level |

---

## Command Reference

| Command | Purpose |
|---------|---------|
| `npm run dev` | Start Vite + BFF together |
| `npm run dev:frontend` | Start only the frontend (5173) |
| `npm run dev:backend` | Start only the backend (3000) |
| `npm run build` | Run type checking + frontend build |
| `npm run start` | Start in production mode (requires build artifacts) |
| `npm test` | Run unit + integration tests |
| `npm run test:e2e` | Run Playwright end-to-end tests |
| `npm run typecheck` | Run type checking only |
| `npm run lint` | Run ESLint |
| `npm run demo` | Run the one-command `scripts/demo.sh` demo script |
| `npm run clean` | Remove dist / build / coverage |

---

## Architecture and Data Flow

```
┌─────────────────────┐                  ┌─────────────────────┐
│  Browser (SPA)       │                  │  Local LLM (Ollama) │
│  React 18 + Vite 5   │   HTTP /api/v1   │  qwen2.5:7b (opt.)  │
│  Zustand + IndexedDB │ ◄──────────────► │  :11434              │
└──────────┬──────────┘                  └──────────┬───────────┘
           │                                         │
           │ /api/v1/*                               │ POST /api/generate
           ▼                                         │
┌────────────────────────────────────────────────────┴──────────┐
│  Fastify 4 BFF (Node 20 + TS 5 strict)                       │
│  ┌─────────┐ ┌─────────────┐ ┌─────────────┐ ┌────────────┐ │
│  │ routes/ │ │ services/   │ │ services/   │ │ services/  │ │
│  │ health  │ │ card_store  │ │ template_   │ │ llm_adapter│ │
│  │ cards   │ │ (SQLite)    │ │ engine      │ │ (Ollama)   │ │
│  │ scripts │ │             │ │ (Handlebars)│ │            │ │
│  │ audit   │ └─────────────┘ └─────────────┘ └────────────┘ │
│  │ export  │ ┌─────────────┐ ┌─────────────┐                │
│  └─────────┘ │ boundary_   │ │ export_     │                │
│              │ guard       │ │ service     │                │
│              │ (3 regexes) │ │ (PDF/MD/TXT)│                │
│              └─────────────┘ └─────────────┘                │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ SQLite STRICT (data/workbench.db)                        │ │
│  │   fact_cards │ audit_events │ llm_traces                 │ │
│  └──────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────┘
```

### Key Boundaries

- **No diagnostic or treatment advice**: Regex checks block directive wording such as “recommend trying,” “recommend using,” “should take,” and “dosage and administration.”
- **No dosage information**: Regex checks block specific numbers combined with units such as mg / ml / mcg / IU / times per day.
- **No decisions on behalf of physicians**: Regex checks block wording such as “as a doctor,” “the doctor believes,” “I recommend,” and “I prescribe.”
- **Evidence backlinks**: `[source=N]` at the end of each sentence must point to `factCard.payload[N].url`.
- **Sentence-by-sentence sign-off**: There is no “sign all” button; a physician must select or edit every sentence.

---

## Demo Flow (30 Seconds)

The fastest option is to run the one-command demo script:

```bash
bash scripts/demo.sh --mode=local    # Automatically start mock Ollama + npm run dev + display browser instructions
```

For manual operation:

1. **Select a drug** (10 seconds): Click lecanemab on the drug-selection page.
2. **Enter a profile** (10 seconds): Enter MMSE=22 + family participation + Medicare.
3. **Generate** (<10 seconds): Click “Next” → the five-section scaffold is rendered.
4. **Review sentences** (30 seconds): View, select, and edit each sentence.
5. **Export** (10 seconds): Select PDF → download → scan the QR codes to verify evidence backlinks.

Total time: **30 seconds (generation + sentence review) + 10 seconds (export)**, saving at least 30% compared with manually drafting a five-section conversation (≥ 5 minutes).

---

## Acceptance Verification

Acceptance criteria for evaluation and spot checks, mapped one-to-one to `docs/VERIFICATION.md`:

| Acceptance Criterion | Verification Script | Expected Result |
|----------------------|---------------------|-----------------|
| **A1 Drug selection + profile → five-section scaffold with sources within 30 seconds** | `tests/e2e/full_pipeline.spec.ts` (9 cases) | All 9 cases open the editor within 30 seconds with a five-section scaffold and five evidence backlinks |
| **A2 Export includes edit history after physician revisions** | `tests/unit/export_service.test.ts` (36 cases) | All three formats—Markdown / PDF / plain text—include “original sentence → revised sentence @ timestamp” |
| **A3 LLM-generated dosage information is blocked by three regex safeguards** | `tests/unit/boundary_rules.test.ts` (34 cases) + `boundary_guard.test.ts` (21 cases) | 100% block rate / 0% false-positive rate |
| **A4 Missing fact-card fields produce a red UI outline and disable export** | `src/frontend/pages/ExportPanel.tsx` + `template_engine_required.test.ts` | `MissingSourceFieldError` red outline + disabled export button |
| **A5 Automatic fallback to template-only rendering when Ollama is offline** | `tests/unit/llm_retry_fallback.test.ts` | Path C (HTTP 5xx) → fallback + `fallback_used=true` |
| **A6 Evidence backlinks for individual PDF sentences open the original sources** | `tests/unit/export_pdf.test.ts` (27 cases) | At least five clickable `/Link` annotations point to FDA / CMS URLs |
| **A7 Quantified baseline comparison** | `tests/integration/baseline.test.ts` | Scaffold group: 100% factual coverage vs baseline: 0%; duration: 60s vs 300s (80% reduction) |

To reproduce:

```bash
npm test               # 32 test files / 508 tests (vitest unit + integration)
npm run test:e2e       # 9 Playwright cases + editor smoke test (requires npm run dev or demo.sh)
npm run typecheck      # TypeScript strict: 0 errors
```

Audit-log query examples:

```bash
# After starting the BFF
curl -s http://127.0.0.1:3000/api/v1/audit/events?type=boundary_breach | jq '.events[0]'
curl -s http://127.0.0.1:3000/api/v1/audit/events?drug_id=lecanemab | jq '.count'
```

Detailed acceptance report: `docs/VERIFICATION.md` (including the A1–A7 acceptance table, 9-case matrix, quantified baseline comparison, and audit examples).

---

## License

This project is intended solely for learning and research. Any clinical use must comply with the applicable policies of the relevant medical institution. All exported text must be reviewed and signed by a licensed physician before use.

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)