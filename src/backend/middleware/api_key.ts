/**
 * API Key middleware（task 4 stub + task 44 HMAC 强化）
 *
 * 两层校验，按强度从低到高：
 *  1) `BFF_API_KEY` 未设置 → dev-bypass 模式：自动生成临时 key 并打印日志，
 *     请求缺任何鉴权头即放行（方便本地浏览器 / curl 调试）。
 *  2) `BFF_API_KEY` 已设置 → enforced 模式：
 *     a) 优先校验 HMAC 签名：请求需带 X-Signature + X-Timestamp + X-Nonce；
 *        签名载荷 = `${method}\n${path}\n${timestamp}\n${nonce}\n${body_hash}`，
 *        使用 HMAC-SHA256(secret) 计算并 hex 编码；时间戳偏差 > 300 秒拒绝。
 *     b) 回退到 X-API-Key 简单等值校验（向后兼容 task 4–43 的客户端）。
 *
 * 选择 a/b 的规则：客户端同时带 X-Signature 与 X-Timestamp 才走 HMAC 路径；
 * 否则按 X-API-Key 校验。两路都失败 → HTTP 401 unauthorized。
 *
 * 使用：
 *   app.addHook('onRequest', apiKeyHook());
 *   // 启动日志里可读到 apiKeyMode / expectedKey(dev only) / devAutoKey
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export type ApiKeyMode = 'enforced' | 'dev-bypass';

export interface ApiKeyContext {
  mode: ApiKeyMode;
  /** enforced 时为环境变量 BFF_API_KEY；dev-bypass 时为 null */
  expectedKey: string | null;
  /** dev-bypass 时自动生成的临时 key（hex 32），启动日志打印给本地用户 */
  devAutoKey: string | null;
}

/** HMAC 时间戳最大允许偏差（秒）；超过视为重放或时钟漂移 */
const HMAC_MAX_CLOCK_SKEW_SECONDS = 300;

let cachedContext: ApiKeyContext | null = null;

function getContext(): ApiKeyContext {
  if (cachedContext !== null) {
    return cachedContext;
  }
  const envKey = process.env.BFF_API_KEY?.trim();
  if (envKey && envKey.length > 0) {
    cachedContext = { mode: 'enforced', expectedKey: envKey, devAutoKey: null };
  } else {
    cachedContext = {
      mode: 'dev-bypass',
      expectedKey: null,
      devAutoKey: randomBytes(16).toString('hex'),
    };
  }
  return cachedContext;
}

/**
 * 测试 / 重启时清缓存（如 dotenv 在测试中晚加载）
 */
export function resetApiKeyContext(): void {
  cachedContext = null;
}

export function getDevAutoKey(): string {
  return getContext().devAutoKey ?? randomBytes(16).toString('hex');
}

/** 给启动日志使用 */
export function describeApiKeyContext(): {
  mode: ApiKeyMode;
  devAutoKey: string | null;
} {
  const ctx = getContext();
  return { mode: ctx.mode, devAutoKey: ctx.devAutoKey };
}

/** 给单元测试与脚本工具使用 */
export function computeHmacSignature(
  secret: string,
  parts: { method: string; path: string; timestamp: string; nonce: string; bodyHash: string },
): string {
  const payload = `${parts.method}\n${parts.path}\n${parts.timestamp}\n${parts.nonce}\n${parts.bodyHash}`;
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

/** 内部：常量化时间比较两个 hex 串 */
function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/** 内部：尝试 HMAC 校验；时间戳偏差超限 / 签名不匹配一律失败 */
function tryHmacVerify(req: FastifyRequest, secret: string): boolean {
  const sig = req.headers['x-signature'];
  const ts = req.headers['x-timestamp'];
  const nonce = req.headers['x-nonce'];
  if (typeof sig !== 'string' || typeof ts !== 'string' || typeof nonce !== 'string') {
    return false;
  }
  const tsNum = Number.parseInt(ts, 10);
  if (!Number.isFinite(tsNum)) {
    return false;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > HMAC_MAX_CLOCK_SKEW_SECONDS) {
    return false;
  }
  const method = req.method.toUpperCase();
  const path = req.url.split('?')[0] ?? req.url;
  // 任务 44 范围内 body 由 Fastify 解析为 JSON 字符串或原始 Buffer；统一计算 SHA-256
  let bodyHash = '';
  const rawBody = (req as unknown as { rawBody?: Buffer | string }).rawBody;
  if (typeof rawBody === 'string' && rawBody.length > 0) {
    bodyHash = createHmac('sha256', '').update(rawBody, 'utf8').digest('hex');
  } else if (Buffer.isBuffer(rawBody) && rawBody.length > 0) {
    bodyHash = createHmac('sha256', '').update(rawBody).digest('hex');
  }
  const expected = computeHmacSignature(secret, {
    method,
    path,
    timestamp: ts,
    nonce,
    bodyHash,
  });
  return safeHexEqual(sig.toLowerCase(), expected.toLowerCase());
}

/** 内部：简单等值校验（向后兼容） */
function trySimpleKey(req: FastifyRequest, expected: string): boolean {
  const provided = req.headers['x-api-key'];
  if (typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  if (provided.length !== expected.length) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

export function apiKeyHook() {
  return async function (request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const ctx = getContext();
    if (ctx.mode === 'dev-bypass') {
      return;
    }
    // HMAC 优先；缺失任一签名头则回退到简单 key
    const hasSigHeaders =
      typeof request.headers['x-signature'] === 'string' ||
      typeof request.headers['x-timestamp'] === 'string';
    const ok = hasSigHeaders
      ? tryHmacVerify(request, ctx.expectedKey as string) ||
        trySimpleKey(request, ctx.expectedKey as string)
      : trySimpleKey(request, ctx.expectedKey as string);
    if (!ok) {
      reply.code(401).send({
        error: 'unauthorized',
        message:
          'Missing or invalid credentials. Provide HMAC headers (X-Signature / X-Timestamp / X-Nonce) or X-API-Key.',
      });
      return;
    }
  };
}