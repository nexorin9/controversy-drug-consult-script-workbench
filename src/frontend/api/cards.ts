/**
 * 极简 HTTP client · SPA ↔ BFF。
 *
 * 当前只覆盖选药页与生成页所需端点（GET /api/v1/cards + GET /api/v1/cards/:id
 * + POST /api/v1/scripts/generate）。所有请求透传 X-API-Key（dev-bypass 时不强制）。
 *
 * 不引入外部 fetch 封装；使用全局 fetch 以避免额外依赖。
 */

import type { FactCard, ScriptSentence } from '../../shared/types.js';

export interface CardListResponse {
  count: number;
  cards: FactCard[];
}

const DEFAULT_TIMEOUT_MS = 8000;

async function request<T>(input: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(input, {
      ...init,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function listCards(): Promise<FactCard[]> {
  const data = await request<CardListResponse>('/api/v1/cards');
  return data.cards;
}

export async function getCard(drugId: string): Promise<FactCard> {
  return request<FactCard>(`/api/v1/cards/${encodeURIComponent(drugId)}`);
}

export interface GenerateScriptRequest {
  drug_id: string;
  patient_profile: {
    mmse_score: number;
    family_decision?: string;
    insurance_status?: string;
  };
  department: 'neurology' | 'memory_clinic';
  use_llm: boolean;
}

export interface GeneratedScriptResponse {
  drug_id: string;
  fact_card_version: number;
  model_version: string;
  fallback_used: boolean;
  attempts: number;
  sentences: ScriptSentence[];
}

export interface GenerateScriptError {
  error: string;
  message?: string;
  breaches?: Array<{
    type: string;
    sentence_id: string;
    matched: string;
  }>;
}

export async function generateScript(
  payload: GenerateScriptRequest,
): Promise<GeneratedScriptResponse> {
  return request<GeneratedScriptResponse>('/api/v1/scripts/generate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}