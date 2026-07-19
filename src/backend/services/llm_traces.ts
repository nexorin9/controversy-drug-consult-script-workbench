/**
 * 本地 LLM 调用追踪存储。
 *
 * 每次 LlmAdapter.generate() 只写一条记录；仅保存 SHA-256 摘要，不保存患者画像、
 * prompt 或模型原文，便于在不扩大敏感数据落盘面的前提下追溯模型版本与 fallback。
 */

import type { Database as DatabaseType } from 'better-sqlite3';
import { getDb } from './db_client.js';

export interface InsertLlmTraceInput {
  ts?: string;
  drug_id: string;
  model_version: string;
  prompt_hash: string;
  response_hash: string;
  source_id_count: number;
  fallback_used: boolean;
  latency_ms: number;
}

export interface LlmTraceRecord {
  id: number;
  ts: string;
  drug_id: string;
  model_version: string;
  prompt_hash: string;
  response_hash: string;
  source_id_count: number;
  fallback_used: boolean;
  latency_ms: number;
}

interface LlmTraceRow extends Omit<LlmTraceRecord, 'fallback_used'> {
  fallback_used: number;
}

export interface LlmTraceWriter {
  insertTrace(input: InsertLlmTraceInput): LlmTraceRecord;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function assertTraceInput(input: InsertLlmTraceInput): void {
  if (!input.drug_id.trim()) throw new TypeError('llm trace drug_id must not be empty');
  if (!input.model_version.trim()) throw new TypeError('llm trace model_version must not be empty');
  if (!SHA256_HEX.test(input.prompt_hash)) throw new TypeError('llm trace prompt_hash must be SHA-256 hex');
  if (!SHA256_HEX.test(input.response_hash)) throw new TypeError('llm trace response_hash must be SHA-256 hex');
  if (!Number.isInteger(input.source_id_count) || input.source_id_count < 0) {
    throw new TypeError('llm trace source_id_count must be a non-negative integer');
  }
  if (!Number.isInteger(input.latency_ms) || input.latency_ms < 0) {
    throw new TypeError('llm trace latency_ms must be a non-negative integer');
  }
}

function mapRow(row: LlmTraceRow): LlmTraceRecord {
  return { ...row, fallback_used: row.fallback_used === 1 };
}

/** 写入一条调用级 trace，并返回数据库生成的 id 与规范化时间戳。 */
export function insertTrace(
  input: InsertLlmTraceInput,
  db: DatabaseType = getDb(),
): LlmTraceRecord {
  assertTraceInput(input);
  const ts = input.ts ?? new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO llm_traces (
      ts, drug_id, model_version, prompt_hash, response_hash,
      source_id_count, fallback_used, latency_ms
    ) VALUES (
      @ts, @drug_id, @model_version, @prompt_hash, @response_hash,
      @source_id_count, @fallback_used, @latency_ms
    )
  `).run({
    ...input,
    ts,
    fallback_used: input.fallback_used ? 1 : 0,
  });

  return {
    id: Number(result.lastInsertRowid),
    ts,
    drug_id: input.drug_id,
    model_version: input.model_version,
    prompt_hash: input.prompt_hash,
    response_hash: input.response_hash,
    source_id_count: input.source_id_count,
    fallback_used: input.fallback_used,
    latency_ms: input.latency_ms,
  };
}

/** 按药物筛选并按时间倒序读取 trace；省略 drugId 时读取全部。 */
export function listTraces(
  drugId?: string,
  db: DatabaseType = getDb(),
): LlmTraceRecord[] {
  const rows = drugId === undefined
    ? db.prepare('SELECT * FROM llm_traces ORDER BY ts DESC, id DESC').all()
    : db.prepare('SELECT * FROM llm_traces WHERE drug_id = ? ORDER BY ts DESC, id DESC').all(drugId);
  return (rows as LlmTraceRow[]).map(mapRow);
}

/** 默认 writer；LlmAdapter 支持注入替身，避免测试依赖全局数据库。 */
export const llmTraceWriter: LlmTraceWriter = { insertTrace };
