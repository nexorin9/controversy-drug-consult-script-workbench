-- =====================================================================
-- 争议药物医患告知脚本工作台 · SQLite STRICT 模式 schema
--
-- 三张核心表（与 task.json 描述对齐）：
--   1) fact_cards     — 事实卡版本库（FDA / CMS 公开事实卡脱敏版）
--   2) audit_events   — 边界守护拦截事件 + 导出审计事件
--   3) llm_traces     — 本地 LLM 调用 trace（prompt/response hash + 模型版本）
--
-- 模式: SQLite STRICT — 拒绝隐式类型转换，所有列必须显式声明类型且匹配。
-- 性能: WAL 模式 + foreign_keys=ON（由 db_client.ts 设置）。
-- 索引: drug_id / (drug_id, ts) / ts（供 audit 查询 + llm trace 查询）。
-- =====================================================================

PRAGMA user_version = 1;

-- ---------------------------------------------------------------------
-- 1) fact_cards：事实卡版本库
-- ---------------------------------------------------------------------
-- 主键 drug_id；同一 drug_id 多个 version 时以 (drug_id, version) 复合历史保留
-- payload 用 TEXT 存 JSON 字符串（STRICT 模式下 TEXT 与 JSON 显式转换）。
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fact_cards (
    drug_id           TEXT    NOT NULL,
    version           INTEGER NOT NULL,
    fda_label_url     TEXT    NOT NULL,
    cms_ncd_url       TEXT    NOT NULL,
    fda_status        TEXT    NOT NULL,           -- accelerated_approval / approved / withdrawn
    cms_status        TEXT    NOT NULL,           -- covered_with_conditions / not_covered / local_only
    payload           TEXT    NOT NULL,           -- JSON: {drug_name, indication, mmse_required, mri_monitoring, adverse_events, monthly_cost_usd_estimate, alternative_drug, ...}
    updated_at        TEXT    NOT NULL,           -- ISO 8601 UTC
    ttl_days          INTEGER NOT NULL,           -- 距 updated_at 多少天后视为过期
    is_active         INTEGER NOT NULL DEFAULT 1, -- 软删除标记（0/1）
    created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (drug_id, version)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_fact_cards_drug_id
    ON fact_cards (drug_id);

CREATE INDEX IF NOT EXISTS idx_fact_cards_active
    ON fact_cards (is_active, drug_id);

-- ---------------------------------------------------------------------
-- 2) audit_events：审计日志（拦截事件 / 导出审计 / 飞检取凭）
-- ---------------------------------------------------------------------
-- event_type: boundary_breach / export_signed / card_loaded / script_generated
-- detail 存 JSON 字符串。
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    ts              TEXT    NOT NULL,                          -- ISO 8601 UTC
    event_type      TEXT    NOT NULL,
    drug_id         TEXT,                                       -- 可空（部分事件与药物无关）
    sentence_id     TEXT,                                       -- 脚手架句 id，可空
    actor           TEXT    NOT NULL DEFAULT 'system',         -- system / doctor_xxx / etc.
    detail          TEXT    NOT NULL DEFAULT '{}'              -- JSON
) STRICT;

CREATE INDEX IF NOT EXISTS idx_audit_events_ts
    ON audit_events (ts);

CREATE INDEX IF NOT EXISTS idx_audit_events_drug_id_ts
    ON audit_events (drug_id, ts);

CREATE INDEX IF NOT EXISTS idx_audit_events_type
    ON audit_events (event_type);

-- ---------------------------------------------------------------------
-- 3) llm_traces：本地 LLM 调用 trace（每次 generate 落一条）
-- ---------------------------------------------------------------------
-- source_id_count: 该次响应带 [source=N] 的句子数（5 = 全部带）
-- fallback_used:   是否走了 template_engine fallback（1/0）
-- latency_ms:      单次 generate 总耗时
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS llm_traces (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    ts                 TEXT    NOT NULL,
    drug_id            TEXT    NOT NULL,
    model_version      TEXT    NOT NULL,
    prompt_hash        TEXT    NOT NULL,   -- SHA256 hex
    response_hash      TEXT    NOT NULL,   -- SHA256 hex
    source_id_count    INTEGER NOT NULL,   -- 期望 5；<5 即触发重试/fallback
    fallback_used      INTEGER NOT NULL DEFAULT 0,
    latency_ms         INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX IF NOT EXISTS idx_llm_traces_drug_id_ts
    ON llm_traces (drug_id, ts);