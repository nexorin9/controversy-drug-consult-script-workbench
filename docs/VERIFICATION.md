# 验收与基线验证

本文档记录可复现的本地验收口径。患者画像均为占位符数据，不包含真实患者信息；脚本只整理公开事实卡，不输出诊断、治疗或剂量建议。

## 运行命令

```bash
npm test
npm run test:e2e
npm run build
```

本轮 Task 43 实测结果：`npm test` 为 **31 files / 499 tests passed**，新增 `script_orchestrator` 流水线测试 **6/6 通过**；此前 `npm run test:e2e` 为 **11 passed**（含 9 条矩阵路径和 2 条编辑器 / 导出冒烟）。完整输出见项目目录下 `task43-full-test.log` 与 `task43-test.log`。本轮额外运行 `npm run build` 时被两处既有 TypeScript 检查问题阻断，详见 `task43-build.log`；不影响本任务新增测试通过，但发布前仍需修正。

- `npm test`：SQLite、事实卡、模板、LLM fallback、边界守护、导出和 baseline。
- `npm run test:e2e`：Chromium 中执行 3 个患者 fixture × 3 张事实卡的 9 条 SPA 路径。
- `npm run build`：执行 TypeScript 严格类型检查与 Vite 生产构建；当前被两个既有测试文件的类型检查问题阻断（见 `task43-build.log`）。

## A1–A7 验收表

| 验收点 | 可核对结果 | 自动化证据 |
|---|---|---|
| A1 选药 + 画像后 30 秒内给出五段脚手架 | 页面出现 opening / mechanism / coverage / monitoring / closing 五张卡；每张卡都有可点击来源徽章；生成等待小于 30 秒 | `tests/e2e/full_pipeline.spec.ts`（9 case） |
| A2 医生修改后导出含修改痕迹 | 导出正文保留最终句，修改痕迹区同时记录原句、改句与时间；SM3 摘要随内容变化 | `tests/unit/export_service.test.ts` 的 Markdown / plain text / PDF 与 edit trace 用例 |
| A3 含剂量或指令性诊疗措辞时拦截 | 三类边界规则命中后停止生成并写 `boundary_breach` 审计事件；API 返回 422 | `tests/unit/boundary_guard.test.ts`、`tests/integration/api.scripts.test.ts` |
| A4 事实卡缺字段时禁止继续导出 | Zod / 模板源字段校验失败；患者页显示 `role=alert` 错误，store 不产生 sentences；导出页无脚手架时拒绝导出 | `tests/unit/card_store.test.ts`、`tests/unit/template_engine.test.ts`、`tests/integration/spa_select_drug_patient_profile.test.tsx` |
| A5 Ollama 离线自动回退纯模板 | 网络错误或无 source 重试耗尽后返回五段模板，`fallback_used=true`，不阻塞医生复核 | `tests/unit/llm_adapter.test.ts`、`tests/integration/api.scripts.test.ts` |
| A6 PDF 证据回链可点击并可扫码 | 每段 backlink 写入 PDF `/Link` + `/URI` 注解；证据页同时写 URL 与 QR；至少五个可点击注解 | `tests/unit/export_service.test.ts` 的 PDF URI 注解与结构用例 |
| A7 baseline 与 9 组合离线验证 | 9 组合均为五段且逐段带 `source_id` / `source_field`；脚手架证据覆盖率 100%；准备时间假设由 300 秒降到 60 秒 | `tests/integration/baseline.test.ts` |

## 9 case 矩阵

| 患者 fixture | Lecanemab | Donanemab | Memantine |
|---|---:|---:|---:|
| `early_ad`（MMSE 22、共同决策、限制性覆盖） | 5/5 段 + 回链 | 5/5 段 + 回链 | 5/5 段 + 回链 |
| `mid_ad`（MMSE 14、家属主导、自费） | 5/5 段 + 回链 | 5/5 段 + 回链 | 5/5 段 + 回链 |
| `family_decision_no`（MMSE 26、本人决策、限制性覆盖） | 5/5 段 + 回链 | 5/5 段 + 回链 | 5/5 段 + 回链 |

这里的矩阵验证**沟通脚手架与证据回链的工程行为**，不判断某患者是否适合某药；MMSE 与药品标签范围的差异只作为医生人工核对项。

## Baseline 量化

### 口径

- **证据覆盖率**：五段中同时具备非空 `source_id` 与 `source_field` 的段数 ÷ 5。
- **人工 baseline**：同样写出五段沟通文本，但没有字段级证据元数据，覆盖率为 `0/5 = 0%`。
- **脚手架组**：五段均由事实卡字段绑定并输出证据元数据，覆盖率为 `5/5 = 100%`。
- **准备时间**：人工从零准备按 5 分钟（300 秒）计；脚手架选药、核对与首轮审句按 60 秒计。

### 结果

| 指标 | 人工 baseline | 有脚手架 | 变化 |
|---|---:|---:|---:|
| 字段级可追溯覆盖率 | 0% | 100% | +100 个百分点 |
| 准备时间（基准假设） | 300 秒 | 60 秒 | 缩短 80% |
| 五段结构完整性 | 5/5（无回链） | 5/5（逐段回链） | 结构不减，增加证据链 |

时间数字是用于离线回归的固定基准假设，不是临床效率研究结论。真实部署应记录匿名化操作耗时，以科室中位数重新校准。

## 完整流水线与失败传播

`ScriptOrchestrator` 固定按以下顺序运行，后续阶段不会在前置阶段失败后继续：

```text
CardStore.getById → TTL 校验 → TemplateEngine.renderDepartment
  → LlmAdapter.generate（可回退纯模板）→ BoundaryGuard.check → ScriptBundle
```

成功时 `ScriptBundle` 同时返回 5 段 `sentences`、空的初始 `doctor_edits`、`model_version`、`fallback_used` 与 `breach_count=0`；医生修改只在浏览器复核阶段产生。`tests/integration/script_orchestrator.test.ts` 独立覆盖事实卡不存在（404）、TTL 过期（409）、模板或本地模型失败（500），以及边界命中（422 + 完整 breach 明细），并验证模板失败时不会调用后续草稿阶段。

## 审计事件示例

边界守护命中后，`audit_events` 记录以下结构（示意值，不含患者标识）：

```json
{
  "event_type": "boundary_breach",
  "drug_id": "<EXAMPLE_DRUG>",
  "sentence_id": "mechanism#2",
  "actor": "boundary_guard",
  "detail": {
    "type": "no_treatment_advice",
    "matched": "<BLOCKED_PHRASE>"
  }
}
```

医生仍需逐句阅读、修改、勾选并亲自签字；系统不自动签署，也不替医生作诊疗判断。
