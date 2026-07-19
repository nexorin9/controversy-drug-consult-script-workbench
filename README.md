# 争议药物医患告知脚本工作台

> 面向门诊 / 记忆门诊医生的离线脚手架：30 秒内从事实卡 + 模板 + 本地 LLM 草稿，生成每句都带证据回链的医患告知脚本；强制做到 **不出诊疗建议 / 不出剂量 / 不替医生判定**，由医生逐句勾选 / 修改后才导出可签字文本。

---

## 项目简介

针对阿尔茨海默病等存在显著争议的高价生物制剂（如 lecanemab、donanemab 等抗体类药物），门诊医生在与患者和家属进行知情告知时，常常面对两类困扰：

- **素材散落多源**：FDA 标签、CMS 国家医保覆盖决定（NCD）、MMSE 评分阈值、MRI 监测频次、ARIA-E/ARIA-H 不良反应、月费用估算、替代方案——信息分散在 5–8 个文档中，口头告知时容易遗漏或说错。
- **边界模糊**：临床指南只给建议措辞，但具体到「这类抗体该不该用 / 何时停 / 副作用怎么处理」，需要医生根据患者个体判断决定。普通 LLM 助手容易越界生成「建议服用」「推荐剂量」等指令性表述。

本工作台提供 **事实卡 + 5 段对话模板 + 本地 LLM 草稿** 三层脚手架：

1. **事实卡**：4 张内置争议药物（lecanemab / donanemab / aducanumab / memantine）的 FDA 标签 + CMS NCD 关键字段脱敏版，每条都带可点击的官方 URL。
2. **5 段对话模板**：开场 / 机制 / 报销 / 监测 / 收尾，按神经内科与记忆门诊两个科室变体预置。
3. **本地 LLM 草稿**：可选调用本机 Ollama（如 qwen2.5:7b），按 5 段硬分隔 prompt 生成草稿，**强制每句末尾带 `[source=N]` 证据回链**，并由三道正则守护拦截越界表述。

医生在脚手架上 **逐句勾选 / 修改**，所有修改留痕（时间戳、原句 → 改句、SM3 摘要），最终导出 Markdown / PDF / 纯文本三种格式的可签字文本，导出时 PDF 含每句证据回链 QR 码与 SM3 摘要页脚供医务处飞检取凭。

---

## 适用场景 / 目标岗位

| 岗位 | 触发时刻 | 痛点 | 工作台提供 |
|------|----------|------|------------|
| **神经内科 / 记忆门诊医生** | 给患者 + 家属首次告知高价抗体药时 | 需在 30–60 分钟谈话中覆盖 5 大块信息且不出错 | 30 秒生成脚手架 → 逐句勾选修改 → 导出可签字文本 |
| **记忆门诊主诊医师** | 家属主导决策、需医生中立的患者 | LLM 易越界生成「应该服用」指令性表述 | 三道正则守护拦截诊疗建议 / 剂量 / 替医生判定 |
| **记忆门诊多学科会诊** | 多医生协同审同一告知文本 | 难以追溯「哪句是谁改的」 | 每条修改带时间戳 + 原句 → 改句 + SM3 摘要 |
| **医务处 / 病案室** | 飞检 / 内审时查阅拦截事件 | 难以证明「LLM 输出已被边界守护拦截」 | audit_events 表存所有拦截事件，可按 drug_id / type 查询 |

---

## 能力要点

- **L0 离线**：不连 HIS / EMR / 处方流 / 医保实时接口 / 任何第三方账号；患者画像仅在浏览器 IndexedDB，不上送后端。
- **强制证据回链**：脚手架每句话末尾带 `[source=N]`，渲染为可点击链接跳转到事实卡原始字段 URL（FDA 标签 / CMS NCD）。
- **强制边界守护**：三道正则拦截「诊疗建议 / 剂量 / 替医生判定」，命中写 `audit_events` 表 + 抛 `BoundaryBreachError` → HTTP 422。
- **医生逐句勾选 / 修改**：禁止「一键签字」按钮；导出时显示修改痕迹（原句 → 改句 @ HH:mm:ss）。
- **导出三格式**：Markdown（可粘贴进病程记录） / PDF（每句证据回链 QR + SM3 摘要） / 纯文本（可粘贴进任何系统）。
- **本地 LLM 可选**：未启用 Ollama 时自动回退到纯模板渲染并标记 `fallback_used=true`。
- **半自动事实卡同步**：`scripts/sync_cards.py` 从 FDA Drugs@FDA 公开 API 拉最新标签写入 `fixtures/cards/`（mock 模式可关）。

---

## 快速开始

### 环境要求

- **Node.js ≥ 20**
- **npm ≥ 10**
- **Ollama**（可选）：本地 LLM 服务，默认模型 `qwen2.5:7b`
  - 安装：见 <https://ollama.com/download>
  - 首次拉取模型：`ollama pull qwen2.5:7b`
  - 不安装也可跑，自动回退到纯模板路径

### 安装

```bash
cd controversy-drug-consult-script-workbench
npm install
```

### 配置（可选）

```bash
cp .env.example .env
# 按需修改 OLLAMA_URL / BFF_API_KEY / DB_PATH / TTL_DAYS / MODEL_NAME
```

默认配置可开箱即跑，无需任何环境变量。

### 启动开发模式

```bash
# 同时启动 Vite 前端（5173）+ Fastify BFF（3000）
npm run dev

# 仅前端（如需手动起 BFF）
npm run dev:frontend

# 仅后端
npm run dev:backend
```

浏览器打开 <http://localhost:5173>，默认进入「选药」页。

### 30 秒演示路径

1. 在选药页点击 **lecanemab** 卡片
2. 在患者画像页填：
   - MMSE：`22`（轻度阿尔茨海默病）
   - 家属参与决策：☑
   - 医保身份：☑ Medicare
   - 科室：神经内科
3. 点击「下一步」进入编辑器 → 5 段脚手架渲染
4. 每句末尾点 `[source=N]` 跳转到 FDA 标签 / CMS NCD
5. 勾选 / 修改任意句子
6. 进入导出页，选 **PDF** 格式 → 下载
7. 用手机扫描 PDF 内每句底部 QR 码 → 跳回原始 URL

### 端到端验证

```bash
npm test               # 单元 + 集成测试（vitest）
npm run test:e2e       # Playwright 端到端（需先 npm run dev 启动服务）
npm run typecheck      # TypeScript 严格模式类型检查
npm run lint           # ESLint
```

### 部署

应用支持 **三种部署模式**：

#### 方式 A：本地 `npm run dev`（开发联调）

```bash
npm install
cp .env.example .env       # 可选：自定义 OLLAMA_URL / BFF_API_KEY 等
npm run dev                # concurrently 拉起 Vite (5173) + Fastify BFF (3000)
```

访问 http://localhost:5173 ；Vite 已将 `/api/*` 代理到 `http://127.0.0.1:3000`。

#### 方式 B：`bash scripts/demo.sh --mode=local`（一键演示）

适合**第一次体验**或**沙箱环境**（无 docker / 无 Ollama 也能跑）：

```bash
bash scripts/demo.sh --mode=local
# 等价于：自动启动 mock Ollama + npm run dev + 等 /health 200 + 打印浏览器提示
# 停止：bash scripts/demo.sh --mode=stop
```

启动后控制台会给出 30 秒演示路径（选 lecanemab → MMSE=22 → 编辑器 → 导出 PDF）。

#### 方式 C：Docker Compose 一键启动（含 Ollama sidecar）

镜像包含 Fastify BFF（3000）+ Vite preview 托管的 SPA（5173）+ Ollama（11434）；
SQLite 与审计日志落到 `./data` 卷，Ollama 模型权重落到 `ollama-data` 卷。

```bash
bash scripts/demo.sh --mode=docker   # 或：docker compose up --build
# 另开终端拉模型（首次必须；后续启动会复用卷内缓存）：
docker compose exec ollama ollama pull qwen2.5:7b
# 浏览器打开 http://localhost:5173
```

常用维护命令：

```bash
docker compose ps                  # 查看两服务健康状态
docker compose logs -f backend     # 查看 BFF 日志
docker compose logs -f ollama      # 查看 Ollama 日志
docker compose down                # 停服（保留 volume / data）
docker compose down -v             # 停服并清掉 Ollama 模型缓存
```

环境变量（可通过项目根目录 `.env` 或 `docker compose --env-file` 覆盖）：

| 变量 | 默认 | 说明 |
|------|------|------|
| `OLLAMA_URL` | `http://ollama:11434`（compose）/ `http://127.0.0.1:11434`（本地 dev） | LLM sidecar 地址 |
| `MODEL_NAME` | `qwen2.5:7b` | Ollama 模型名 |
| `BFF_API_KEY` | 空（dev 模式自动放行） | 启用后强制校验 X-API-Key（HMAC 签名 或 X-API-Key） |
| `BFF_CORS_ORIGIN` | `true` | CORS 允许源；生产建议收敛到具体域名 |
| `DB_PATH` | `./data/workbench.db`（本地）/ `/app/data/workbench.db`（compose） | SQLite 文件路径 |
| `TTL_DAYS` | `180` | 事实卡有效期 |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |

---

## 命令速查

| 命令 | 用途 |
|------|------|
| `npm run dev` | 同时启动 Vite + BFF |
| `npm run dev:frontend` | 仅前端（5173） |
| `npm run dev:backend` | 仅后端（3000） |
| `npm run build` | 类型检查 + 前端构建 |
| `npm run start` | 生产模式启动（依赖 build 产物） |
| `npm test` | 跑单元 + 集成测试 |
| `npm run test:e2e` | 跑 Playwright 端到端 |
| `npm run typecheck` | 仅类型检查 |
| `npm run lint` | ESLint |
| `npm run demo` | 跑 `scripts/demo.sh` 一键演示脚本 |
| `npm run clean` | 清理 dist / build / coverage |

---

## 架构与数据流

```
┌─────────────────────┐                  ┌─────────────────────┐
│  浏览器 (SPA)        │                  │  本机 LLM (Ollama)   │
│  React 18 + Vite 5   │   HTTP /api/v1   │  qwen2.5:7b (可选)   │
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
│              │ (3 正则)    │ │ (PDF/MD/TXT)│                │
│              └─────────────┘ └─────────────┘                │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ SQLite STRICT (data/workbench.db)                        │ │
│  │   fact_cards │ audit_events │ llm_traces                 │ │
│  └──────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────┘
```

### 关键边界

- **不出诊疗建议**：正则拦截「建议尝试 / 推荐使用 / 应该服用 / 用法用量」等指令性措辞
- **不出剂量**：正则拦截具体数字 + 单位（mg / ml / mcg / IU / 次/日 等）
- **不替医生判定**：正则拦截「我作为医生 / 医生认为 / I recommend / I prescribe」等
- **证据回链**：每句末尾 `[source=N]` 强制指向 factCard.payload[N].url
- **逐句签字**：禁止「一键签字」按钮；医生必须逐句勾选或修改

---

## 演示路径（30 秒）

最快路径是直接跑一键脚本：

```bash
bash scripts/demo.sh --mode=local    # 自动启 mock Ollama + npm run dev + 提示浏览器
```

如果想手动操作：

1. **选药**（10 秒）：在选药页点击 lecanemab
2. **画像**（10 秒）：填 MMSE=22 + 家属决策 + Medicare
3. **生成**（<10 秒）：点击「下一步」→ 5 段脚手架渲染
4. **审句**（30 秒）：每句查看 + 勾选 + 修改
5. **导出**（10 秒）：选 PDF → 下载 → 扫码验证证据回链

总计 **30 秒（生成 + 审句）+ 10 秒（导出）**，相比手工撰写 5 段对话（≥ 5 分钟）节省 ≥ 30%。

---

## 验收

面向评估 / 飞检的验收点（与 `docs/VERIFICATION.md` 一一对应）：

| 验收点 | 对应验证脚本 | 期望结果 |
|--------|--------------|----------|
| **A1 选药+画像 → 30 秒内 5 段脚手架带 source** | `tests/e2e/full_pipeline.spec.ts`（9 case） | 9 case 全部 30 秒内进入编辑器、5 段脚手架、5 个证据回链 |
| **A2 医生修改后导出含修改痕迹** | `tests/unit/export_service.test.ts`（36 case） | Markdown / PDF / 纯文本 三格式均含「原句 → 改句 @ 时间戳」 |
| **A3 LLM 输出剂量被三道正则拦截** | `tests/unit/boundary_rules.test.ts`（34 case）+ `boundary_guard.test.ts`（21 case） | 拦截率 100% / 误报率 0% |
| **A4 事实卡缺字段 UI 红框+禁用导出** | `src/frontend/pages/ExportPanel.tsx` + `template_engine_required.test.ts` | `MissingSourceFieldError` 红框 + 导出按钮禁用 |
| **A5 Ollama 离线自动回退纯模板** | `tests/unit/llm_retry_fallback.test.ts` | 路径 C（HTTP 5xx）→ fallback + `fallback_used=true` |
| **A6 PDF 逐句点击证据回链跳原文** | `tests/unit/export_pdf.test.ts`（27 case） | 至少 5 个可点击 `/Link` 注解指向 FDA / CMS URL |
| **A7 baseline 对照量化** | `tests/integration/baseline.test.ts` | 脚手架组事实覆盖率 100% vs baseline 0%；时长 60s vs 300s（缩短 80%） |

复现方式：

```bash
npm test               # 32 个测试文件 / 508 个测试（vitest 单元 + 集成）
npm run test:e2e       # Playwright 9 case + 编辑器冒烟（需 npm run dev 或 demo.sh 已起）
npm run typecheck      # TypeScript strict 0 errors
```

审计日志查询示例：

```bash
# 启动 BFF 后
curl -s http://127.0.0.1:3000/api/v1/audit/events?type=boundary_breach | jq '.events[0]'
curl -s http://127.0.0.1:3000/api/v1/audit/events?drug_id=lecanemab | jq '.count'
```

详细验收报告：`docs/VERIFICATION.md`（含 A1-A7 验收表 + 9 case 矩阵 + baseline 量化 + 审计示例）。

---

## License

本项目仅供学习与研究使用。临床使用须遵守所在医疗机构规范，所有导出文本须由执业医师审核签字后方可使用。

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)