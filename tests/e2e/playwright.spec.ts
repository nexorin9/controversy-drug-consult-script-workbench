/**
 * Playwright 编辑器冒烟（task 10）。
 *
 * 流程：
 *   1. 启动 mock Ollama（如有）+ 后端
 *   2. 打开 SPA → 选药 → 患者画像 → 生成（fallback 路径）
 *   3. 进入 /editor
 *   4. 验证 5 段 SentenceCard 全部渲染
 *   5. 验证每句 SourceLinkBadge 含 [来源: ...]
 *   6. 修改 1 句 → 验证修改痕迹行出现
 *   7. 勾选 5 句 → 验证 store.doctor_approvals 计数
 *   8. 验证无「一键签字」按钮
 *
 * 注：本环境未安装 Playwright 浏览器，本文件保留供 task 41 的端到端套件
 * 与 GitHub Actions 复用。当前以 vitest + React Testing Library 在
 * tests/integration/spa_editor.test.tsx 跑相同的核心断言。
 */

import { test, expect } from '@playwright/test';
import { installWorkbenchApiMock } from './mock_workbench_api.js';

test.describe('ScriptEditor smoke (task 10)', () => {
  test.beforeEach(async ({ page }) => {
    await installWorkbenchApiMock(page);
  });
  test('renders 5 SentenceCards, lets doctor edit + approve, no one-click sign', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Lecanemab/i }).click();
    await page.getByLabel('MMSE 评分').fill('22');
    await page.getByLabel('医患共同决策').check();
    await page.getByLabel('限制性覆盖').check();
    await page.getByRole('button', { name: /下一步/ }).click();

    // 进入编辑器
    await expect(page.getByRole('heading', { name: /脚手架编辑/ })).toBeVisible();

    // 5 段脚手架
    const cards = page.locator('article.sentence-card');
    await expect(cards).toHaveCount(5);

    // 每句 SourceLinkBadge 存在
    const badges = page.locator('.source-badge');
    await expect(badges).toHaveCount(5);

    // 修改 1 句
    const firstTextarea = page.locator('textarea').first();
    await firstTextarea.fill('修改后的医生原话');

    // 修改痕迹行
    await expect(page.locator('.sentence-card-trace')).toBeVisible();
    await expect(page.locator('.sentence-card-trace-from')).toContainText('本次核对 Lecanemab');
    await expect(page.locator('.sentence-card-trace-to')).toContainText('修改后的医生原话');

    // 勾选 5 句
    const checkboxes = page.locator('article.sentence-card input[type="checkbox"]');
    for (let i = 0; i < 5; i++) {
      await checkboxes.nth(i).check();
    }
    await expect(page.getByText(/已勾选 5 \/ 5 句/)).toBeVisible();

    // 无「一键签字」按钮
    await expect(page.getByRole('button', { name: /一键签字|一键签署|sign all/i })).toHaveCount(0);

    // 进入导出页
    await page.getByRole('button', { name: /下一步.*导出/ }).click();
    await expect(page.getByRole('heading', { name: /导出/ })).toBeVisible();
  });
});

test.describe('ExportPanel smoke (task 31)', () => {
  test.beforeEach(async ({ page }) => {
    await installWorkbenchApiMock(page);
  });

  test('三选一 radio 切换 + 修改痕迹预览 + 导出按钮触发下载 + 无一键签字', async ({
    page,
  }) => {
    // 复用 ScriptEditor 流走到 /export
    await page.goto('/');
    await page.getByRole('button', { name: /Lecanemab/i }).click();
    await page.getByLabel('MMSE 评分').fill('22');
    await page.getByLabel('医患共同决策').check();
    await page.getByLabel('限制性覆盖').check();
    await page.getByRole('button', { name: /下一步/ }).click();
    await expect(page.getByRole('heading', { name: /脚手架编辑/ })).toBeVisible();

    // 先在编辑器修改 1 句 + 勾选 5 句，让 ExportPanel 预览有 1 条修改痕迹
    const firstTextarea = page.locator('textarea').first();
    await firstTextarea.fill('修改后的医生原话');
    const checkboxes = page.locator('article.sentence-card input[type="checkbox"]');
    for (let i = 0; i < 5; i++) {
      await checkboxes.nth(i).check();
    }
    await page.getByRole('button', { name: /下一步.*导出/ }).click();
    await expect(page.getByRole('heading', { name: /导出/ })).toBeVisible();

    // 三选一 radio 全在场
    const radios = page.locator('input[name="export-format"]');
    await expect(radios).toHaveCount(3);
    await expect(page.getByLabel('Markdown')).toBeChecked();
    await expect(page.getByLabel('PDF')).not.toBeChecked();
    await expect(page.getByLabel('纯文本')).not.toBeChecked();

    // 修改痕迹预览有 1 条（刚才修改了 opening）
    await expect(page.getByText(/医生修改痕迹预览（1 条）/)).toBeVisible();
    await expect(page.locator('.export-trace-item')).toHaveCount(1);
    await expect(page.locator('.export-trace-edited').first()).toContainText(
      '修改后的医生原话',
    );

    // 版本元数据汇总表
    await expect(page.getByText('事实卡版本')).toBeVisible();
    await expect(page.getByText('模板版本')).toBeVisible();
    await expect(page.getByText('LLM 模型版本')).toBeVisible();
    await expect(page.getByText('FDA 标签 URL')).toBeVisible();
    await expect(page.getByText('CMS NCD URL')).toBeVisible();

    // 切换 radio 到 PDF / 纯文本，按钮 label 跟随切换
    await page.getByLabel('PDF').check();
    await expect(page.getByRole('button', { name: /导出 PDF/ })).toBeVisible();
    await page.getByLabel('纯文本').check();
    await expect(page.getByRole('button', { name: /导出 纯文本/ })).toBeVisible();

    // 无「一键签字」按钮
    await expect(
      page.getByRole('button', { name: /一键签字|一键签署|sign all/i }),
    ).toHaveCount(0);

    // 触发下载：监听 download 事件 + 校验 POST /api/v1/scripts/export body 含 format=txt
    let downloadFilename: string | undefined;
    const downloadPromise = page.waitForEvent('download');
    const exportRequestPromise = page.waitForRequest(
      (req) =>
        req.url().includes('/api/v1/scripts/export') && req.method() === 'POST',
    );
    await page.getByRole('button', { name: /导出 纯文本/ }).click();
    const [download, exportRequest] = await Promise.all([
      downloadPromise,
      exportRequestPromise,
    ]);
    downloadFilename = download.suggestedFilename();
    expect(downloadFilename).toMatch(/^consult_lecanemab_\d+\.txt$/);
    const exportBody = exportRequest.postDataJSON() as { format?: string };
    expect(exportBody.format).toBe('txt');

    // 下载完成 → 顶部绿色 status banner 显示文件名
    await expect(page.getByText(/已导出：/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(downloadFilename)).toBeVisible();
  });
});