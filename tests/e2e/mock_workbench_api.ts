import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import {
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
  rgb,
} from 'pdf-lib';
import type {
  DepartmentVariant,
  FactCard,
  PatientProfile,
  ScriptSentence,
} from '../../src/shared/types.js';
import { createMockOllamaServer } from '../../scripts/mock_ollama.js';

export interface E2ePatientFixture extends PatientProfile {
  id: string;
  label: string;
  department: DepartmentVariant;
}

export const E2E_DRUG_IDS = ['lecanemab', 'donanemab', 'memantine'] as const;
export const E2E_PATIENT_IDS = ['early_ad', 'mid_ad', 'family_decision_no'] as const;

function loadJson<T>(...parts: string[]): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), ...parts), 'utf8')) as T;
}

export const E2E_CARDS = E2E_DRUG_IDS.map((drugId) =>
  loadJson<FactCard>('fixtures', 'cards', `${drugId}.json`),
);

export const E2E_PATIENTS = E2E_PATIENT_IDS.map((patientId) =>
  loadJson<E2ePatientFixture>('fixtures', 'patients', `${patientId}.json`),
);

function mockSentences(
  card: FactCard,
  department: DepartmentVariant,
  modelVersion: string,
): ScriptSentence[] {
  return [
    ['opening', 1, 'drug_name', 'payload.drug_name', `本次核对 ${card.payload.drug_name} 的公开事实卡。`],
    ['mechanism', 2, 'indication', 'payload.indication', card.payload.indication],
    ['coverage', 3, 'cms_status', 'cms_status', `报销状态为 ${card.cms_status}，以经办核对为准。`],
    ['monitoring', 4, 'mri_monitoring', 'payload.mri_monitoring.frequency', card.payload.mri_monitoring.frequency],
    ['closing', 5, 'disclaimer', 'payload.disclaimer', card.payload.disclaimer],
  ].map(([step_id, order, source_id, source_field, text]) => ({
    step_id: step_id as ScriptSentence['step_id'],
    order: order as number,
    dept_variant: department,
    text: text as string,
    source_id: source_id as string,
    source_field: source_field as string,
    model_version: modelVersion,
    fallback_used: false,
  }));
}

interface MockExportBody {
  sentences?: ScriptSentence[];
  doctor_edits?: Record<string, string>;
  fact_card?: FactCard;
  format?: string;
}

async function buildEvidenceLinkedPdf(body: MockExportBody): Promise<Buffer> {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const editedText = Object.values(body.doctor_edits ?? {})[0] ?? 'none';
  const card = body.fact_card;
  const urls = card === undefined
    ? []
    : [card.fda_label_url, card.cms_ncd_url];

  document.setTitle(`Consultation export: ${card?.drug_id ?? 'unknown'}`);
  document.setSubject(`Doctor edit trace: ${editedText}`);
  page.drawText('Evidence-linked consultation script', {
    x: 48,
    y: 790,
    size: 16,
    font,
  });
  page.drawText(`Doctor edit trace is stored in PDF metadata (${Object.keys(body.doctor_edits ?? {}).length}).`, {
    x: 48,
    y: 758,
    size: 10,
    font,
  });

  const linkAnnotations = urls.map((url, index) => {
    const y = 710 - index * 28;
    page.drawText(index === 0 ? 'FDA evidence link' : 'CMS evidence link', {
      x: 48,
      y,
      size: 11,
      font,
      color: rgb(0.05, 0.3, 0.75),
    });
    return document.context.register(
      document.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [46, y - 3, 180, y + 13],
        Border: [0, 0, 0],
        A: {
          Type: 'Action',
          S: 'URI',
          URI: PDFString.of(url),
        },
      }),
    );
  });
  page.node.set(PDFName.of('Annots'), document.context.obj(linkAnnotations));

  return Buffer.from(await document.save());
}

export async function installWorkbenchApiMock(page: Page): Promise<void> {
  const ollama = await createMockOllamaServer();
  page.once('close', () => {
    void ollama.close();
  });

  await page.route('**/api/v1/cards', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: E2E_CARDS.length, cards: E2E_CARDS }),
    });
  });

  await page.route('**/api/v1/cards/*', async (route) => {
    const drugId = new URL(route.request().url()).pathname.split('/').pop();
    const card = E2E_CARDS.find((candidate) => candidate.drug_id === drugId);
    await route.fulfill({
      status: card === undefined ? 404 : 200,
      contentType: 'application/json',
      body: JSON.stringify(card ?? { error: 'not_found' }),
    });
  });

  await page.route('**/api/v1/scripts/generate', async (route) => {
    const input = route.request().postDataJSON() as {
      drug_id: string;
      department: DepartmentVariant;
      use_llm?: boolean;
    };
    const card = E2E_CARDS.find((candidate) => candidate.drug_id === input.drug_id);
    if (card === undefined) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'card_not_found' }),
      });
      return;
    }

    let modelVersion = 'template-only-e2e';
    if (input.use_llm === true) {
      const ollamaResponse = await fetch(`${ollama.url}/api/generate?case=normal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen2.5:7b-mock',
          prompt: `Generate five evidence-linked sections for ${card.drug_id}`,
          stream: false,
        }),
      });
      if (!ollamaResponse.ok) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'mock_ollama_unavailable' }),
        });
        return;
      }
      const ollamaBody = (await ollamaResponse.json()) as { model: string };
      modelVersion = ollamaBody.model;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        drug_id: card.drug_id,
        fact_card_version: card.version,
        model_version: modelVersion,
        fallback_used: false,
        attempts: 1,
        sentences: mockSentences(card, input.department, modelVersion),
      }),
    });
  });

  // 导出 mock 生成真实可解析 PDF；这样 e2e 能验证修改痕迹元数据与证据链接注解。
  await page.route('**/api/v1/scripts/export', async (route) => {
    const body = route.request().postDataJSON() as MockExportBody;
    const format = body?.format ?? 'markdown';
    const ext = format === 'pdf' ? 'pdf' : format === 'txt' ? 'txt' : 'md';
    const mime =
      format === 'pdf'
        ? 'application/pdf'
        : format === 'txt'
        ? 'text/plain;charset=utf-8'
        : 'text/markdown;charset=utf-8';
    const payload =
      format === 'pdf'
        ? await buildEvidenceLinkedPdf(body)
        : Buffer.from(`# mock export\nformat=${format}\nsentences=${body.sentences?.length ?? 0}\n`);
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': mime,
        'X-Export-Filename': `consult_${body.fact_card?.drug_id ?? 'unknown'}_${Date.now()}.${ext}`,
      },
      body: payload,
    });
  });
}
