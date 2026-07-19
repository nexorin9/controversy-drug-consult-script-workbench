import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import {
  E2E_CARDS,
  E2E_PATIENTS,
  installWorkbenchApiMock,
} from './mock_workbench_api.js';

const FAMILY_LABEL: Record<string, string> = {
  patient_decides: '患者本人决策',
  family_decides: '家属主导',
  shared: '医患共同决策',
  pending: '待定/暂缓',
};

const INSURANCE_LABEL: Record<string, string> = {
  covered_with_conditions: '限制性覆盖',
  not_covered: '不覆盖',
  local_only: '地区差异',
  self_pay: '自费',
};

const DEPARTMENT_LABEL = {
  neurology: '神经内科',
  memory_clinic: '记忆门诊',
};

function pdfLinkUris(document: PDFDocument): string[] {
  return document.getPages().flatMap((page) => {
    const annotations = page.node.Annots();
    if (!(annotations instanceof PDFArray)) return [];

    return annotations.asArray().flatMap((reference) => {
      const annotation = document.context.lookup(reference, PDFDict);
      const action = annotation?.lookup(PDFName.of('A'), PDFDict);
      const uri = action?.lookup(PDFName.of('URI'));
      return uri === undefined ? [] : [uri.toString().replace(/^\(|\)$/g, '')];
    });
  });
}

function factCardHasSource(card: (typeof E2E_CARDS)[number], sourceId: string): boolean {
  return Object.prototype.hasOwnProperty.call(card, sourceId) ||
    Object.prototype.hasOwnProperty.call(card.payload, sourceId);
}

test.describe('A1-A2/A6 full fixture pipeline: 3 patients × 3 drugs', () => {
  for (const patient of E2E_PATIENTS) {
    for (const card of E2E_CARDS) {
      test(`${patient.id} × ${card.drug_id}: generate, review, edit, approve, and export PDF`, async ({
        page,
      }) => {
        await installWorkbenchApiMock(page);
        await page.goto('/drug');

        await page
          .getByRole('button', {
            name: new RegExp(
              `选择 ${card.payload.drug_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
            ),
          })
          .click();

        await page.getByLabel('MMSE 评分').fill(String(patient.mmse_score));
        await page.getByLabel(FAMILY_LABEL[patient.family_decision ?? 'shared']).check();
        await page
          .getByLabel(INSURANCE_LABEL[patient.insurance_status ?? 'covered_with_conditions'])
          .check();
        await page.getByLabel(DEPARTMENT_LABEL[patient.department]).check();
        await page.getByLabel(/使用本地 Ollama 草稿/).check();

        const generateRequestPromise = page.waitForRequest(
          (request) =>
            request.method() === 'POST' && request.url().includes('/api/v1/scripts/generate'),
        );
        const startedAt = Date.now();
        await page.getByRole('button', { name: /下一步.*编辑器/ }).click();
        const generateRequest = await generateRequestPromise;
        const generateBody = generateRequest.postDataJSON() as { use_llm?: boolean };
        expect(generateBody.use_llm).toBe(true);
        await expect(page.getByRole('heading', { name: /脚手架编辑/ })).toBeVisible();
        expect(Date.now() - startedAt).toBeLessThan(30_000);

        const sections = page.locator('article.sentence-card');
        await expect(sections).toHaveCount(5);
        const sourceLinks = sections.locator('a.source-badge');
        await expect(sourceLinks).toHaveCount(5);
        for (let index = 0; index < 5; index += 1) {
          const link = sourceLinks.nth(index);
          const href = await link.getAttribute('href');
          expect([card.fda_label_url, card.cms_ncd_url]).toContain(href);
          const ariaLabel = await link.getAttribute('aria-label');
          const sourceId = ariaLabel?.match(/[（(]([^()（）]+)[）)]$/)?.[1];
          expect(sourceId, `source id for section ${index + 1}`).toBeTruthy();
          expect(factCardHasSource(card, sourceId!)).toBe(true);
        }

        const editedText = `医生复核：${patient.id} × ${card.drug_id}`;
        await sections.locator('textarea').first().fill(editedText);
        await expect(sections.locator('.sentence-card-trace').first()).toContainText(editedText);

        const approvals = sections.locator('input[type="checkbox"]');
        await expect(approvals).toHaveCount(5);
        for (let index = 0; index < 5; index += 1) await approvals.nth(index).check();
        await expect(page.getByText(/已勾选 5 \/ 5 句/)).toBeVisible();

        await page.getByRole('button', { name: /下一步.*导出/ }).click();
        await expect(page.getByRole('heading', { name: /导出/ })).toBeVisible();
        await expect(page.getByText('qwen2.5:7b-mock', { exact: true })).toBeVisible();
        await expect(page.locator('.export-trace-edited')).toContainText(editedText);
        await page.getByLabel('PDF').check();

        const requestPromise = page.waitForRequest(
          (request) =>
            request.method() === 'POST' && request.url().includes('/api/v1/scripts/export'),
        );
        const downloadPromise = page.waitForEvent('download');
        await page.getByRole('button', { name: /导出 PDF/ }).click();
        const [request, download] = await Promise.all([requestPromise, downloadPromise]);

        const exportBody = request.postDataJSON() as {
          doctor_edits?: Record<string, string>;
          sentences?: Array<{ source_id?: string }>;
        };
        expect(Object.values(exportBody.doctor_edits ?? {})).toContain(editedText);
        expect(exportBody.sentences).toHaveLength(5);
        expect(download.suggestedFilename()).toMatch(new RegExp(`^consult_${card.drug_id}_\\d+\\.pdf$`));

        const downloadPath = await download.path();
        expect(downloadPath).not.toBeNull();
        const pdfBytes = await readFile(downloadPath!);
        expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
        const pdf = await PDFDocument.load(pdfBytes);
        expect(pdf.getSubject()).toContain(editedText);
        const linkUris = pdfLinkUris(pdf);
        expect(linkUris).toEqual(expect.arrayContaining([card.fda_label_url, card.cms_ncd_url]));
      });
    }
  }
});
