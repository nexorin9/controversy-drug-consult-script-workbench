/**
 * BFF 配置层（task 12）
 *
 * 职责：
 *   1) 集中声明全部运行时配置项 + 默认值
 *   2) 解析 .env（轻量自实现，避免 dotenv 依赖）
 *   3) 暴露 typed Config 接口给 routes/services
 *   4) 提供 logEffectiveConfig() 启动日志，便于排障
 *
 * 注意：
 *   - `.env` 文件**可选**：存在才解析；缺省走内置默认值（demo / CI 友好）
 *   - `.env` 仅覆盖 process.env 中未显式设置的项；不会强行覆盖命令行/env 传入的值
 *   - 真实生产密钥不应入仓：`.env` 已在 .gitignore 排除；`.env.example` 作为模板
 */

import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

export interface AppConfig {
  /** Ollama HTTP 入口 */
  ollamaUrl: string;
  /** 默认模型（task 6 LLM 适配层读取） */
  modelName: string;
  /** LLM HTTP 超时（毫秒） */
  llmTimeoutMs: number;
  /** BFF 监听端口 */
  bffPort: number;
  /** BFF 监听 host */
  bffHost: string;
  /** 是否强制校验 X-API-Key */
  apiKeyEnforced: boolean;
  /** dev 模式下自动生成的临时 key（仅用于启动日志展示） */
  devAutoKey: string;
  /** SQLite db 文件路径 */
  dbPath: string;
  /** 事实卡 TTL（天） */
  ttlDays: number;
  /** CORS 允许源；true = 全部放行（dev） */
  corsOrigin: string | true;
  /** 日志级别 */
  logLevel: string;
  /** Audit 列表默认 page size */
  auditDefaultPageSize: number;
  /** Audit 列表最大 page size */
  auditMaxPageSize: number;
}

/** 简易 .env 解析器：KEY=value 一行一对，# 起头为注释；空 value 视为 undefined。 */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // 去掉包裹引号（单/双）
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * 加载 .env 文件（如果存在），用其中的值**补足** process.env 中未设置的项。
 * 已存在的 process.env 项不会被覆盖（环境变量优先级更高）。
 */
export function loadDotEnv(envFile: string = resolve(process.cwd(), '.env')): {
  loaded: boolean;
  path: string;
  entries: Record<string, string>;
} {
  if (!existsSync(envFile)) {
    return { loaded: false, path: envFile, entries: {} };
  }
  const parsed = parseDotEnv(readFileSync(envFile, 'utf-8'));
  let count = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
      count += 1;
    }
  }
  return { loaded: true, path: envFile, entries: parsed };
}

/** 生成 dev 模式临时 key（与 api_key.getDevAutoKey 同语义，独立避免循环依赖） */
function generateDevAutoKey(): string {
  // crypto.randomBytes 是 node 内置，避免再依赖 sm-crypto
  // 这里只需要"看起来像 key"，不必 SM3
  // 用 16 字节 hex（32 字符），与 api_key.getDevAutoKey() 输出一致
  return randomBytes(16).toString('hex');
}

/** 解析一个数字 env 项；非法则用 fallback。 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isInteger(n) ? n : fallback;
}

/**
 * 取当前生效配置。同步函数：每次取都从 process.env 读最新值，便于测试隔离。
 */
export function getConfig(): AppConfig {
  const apiKeyEnforced = !!process.env.BFF_API_KEY?.trim();
  return {
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
    modelName: process.env.MODEL_NAME ?? 'qwen2.5:7b',
    llmTimeoutMs: envInt('LLM_TIMEOUT_MS', 30_000),
    bffPort: envInt('BFF_PORT', 3000),
    bffHost: process.env.BFF_HOST ?? '0.0.0.0',
    apiKeyEnforced,
    devAutoKey: apiKeyEnforced ? '' : generateDevAutoKey(),
    dbPath: process.env.DB_PATH ?? resolve(process.cwd(), 'data', 'workbench.db'),
    ttlDays: envInt('TTL_DAYS', 180),
    corsOrigin: process.env.BFF_CORS_ORIGIN ?? true,
    logLevel: process.env.LOG_LEVEL ?? 'info',
    auditDefaultPageSize: envInt('AUDIT_DEFAULT_PAGE_SIZE', 50),
    auditMaxPageSize: envInt('AUDIT_MAX_PAGE_SIZE', 500),
  };
}

/**
 * 打印生效配置（启动日志）。不在控制台打印任何密钥值。
 */
export function logEffectiveConfig(cfg: AppConfig = getConfig()): void {
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify(
      {
        bffPort: cfg.bffPort,
        bffHost: cfg.bffHost,
        dbPath: cfg.dbPath,
        ollamaUrl: cfg.ollamaUrl,
        modelName: cfg.modelName,
        llmTimeoutMs: cfg.llmTimeoutMs,
        ttlDays: cfg.ttlDays,
        apiKeyEnforced: cfg.apiKeyEnforced,
        apiKeyPresent: !!process.env.BFF_API_KEY,
        corsOrigin: cfg.corsOrigin === true ? 'true (any)' : cfg.corsOrigin,
        logLevel: cfg.logLevel,
        auditDefaultPageSize: cfg.auditDefaultPageSize,
        auditMaxPageSize: cfg.auditMaxPageSize,
      },
      null,
      2,
    ),
  );
}