/**
 * Fastify 4 BFF 入口
 *
 * 职责：
 *   1) 注册 CORS / Helmet / Swagger / 业务路由
 *   2) 在 onReady 中：
 *      - 打开 db（默认 data/workbench.db）
 *      - seed fixtures/cards/*.json（仅当 DB 内无 active card 时执行）
 *      - 打印生效配置（监听端口 / DB 路径 / API key 模式 / CORS 允许源）
 *   3) 监听 0.0.0.0:3000（端口由 BFF_PORT 环境变量覆盖）
 *
 * 集成：scripts/demo.sh 与 npm run dev:backend 都通过 tsx 拉起此文件。
 * 后续 task（5 / 6 / 8 / 11 / 12 / 43）会陆续追加 scripts/audit/export 路由，
 * server.ts 仅做注册，不直接持有业务逻辑。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { resolve } from 'node:path';
import { apiKeyHook, getDevAutoKey } from './middleware/api_key.js';
import { getDb } from './services/db_client.js';
import { CardStore } from './services/card_store.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerCardRoutes } from './routes/cards.js';
import {
  registerScriptRoutes,
  type ScriptRouteGenerator,
  type ScriptRouteExporter,
  makeExporterWithDb,
} from './routes/scripts.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerOpenApi } from './openapi.js';
import { BoundaryBreachError } from './errors.js';

export interface BuildServerOptions {
  enableApiKey?: boolean;
  logger?: boolean | object;
  cardsFixtureDir?: string;
  scriptGenerator?: ScriptRouteGenerator;
  scriptExporter?: ScriptRouteExporter;
  /**
   * Optional hook for tests to register additional routes after the
   * production route set (and after the BoundaryBreach → 422 error handler
   * is wired). Used by `tests/integration/boundary_422.test.ts` to inject a
   * route that throws `BoundaryBreachError` so the Fastify-level error
   * handler can be exercised without polluting production paths.
   */
  testRoutes?: (app: FastifyInstance) => void;
}

export async function buildServer(options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: false,
  });

  // 安全头
  await app.register(helmet, { contentSecurityPolicy: false });

  // CORS：本地 dev / docker compose 默认全开；prod 建议用环境变量限制
  await app.register(cors, {
    origin: process.env.BFF_CORS_ORIGIN ?? true,
    credentials: false,
    methods: ['GET', 'POST', 'OPTIONS'],
  });

  // API Key（dev 模式自动放行；env BFF_API_KEY 设置后强制校验）
  if (options.enableApiKey ?? true) {
    app.addHook('onRequest', apiKeyHook());
  }

  // 全局错误处理：把 BoundaryBreachError 统一映射成 HTTP 422 + 标准化 body
  // 这是 task 36 的关键落点 —— 即便某个 route 自身忘了 try/catch，
  // Fastify setErrorHandler 仍把异常统一收敛成 {error, message, breaches}
  // 响应体，与 routes/scripts.ts 中脚本生成端点的 422 响应保持同形。
  app.setErrorHandler((error, request, reply) => {
    if (BoundaryBreachError.isBoundaryBreachError(error)) {
      return reply.code(422).send({
        error: 'boundary_breach',
        message: error.message,
        breaches: error.breaches,
      });
    }
    // Fastify 默认会把 error.statusCode 当作 HTTP 状态码；保留其日志与传播
    // 行为，避免误把非 boundary 错误吞掉。
    const statusCode =
      typeof (error as { statusCode?: number }).statusCode === 'number'
        ? (error as { statusCode?: number }).statusCode!
        : 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, 'unhandled error in BFF');
    }
    return reply.code(statusCode).send({
      error:
        statusCode === 500
          ? 'internal_error'
          : (error as { code?: string }).code ?? 'request_error',
      message: error.message ?? 'Unexpected error',
    });
  });

  // OpenAPI + Swagger UI（/docs）
  await registerOpenApi(app);

  // 业务路由
  registerHealthRoutes(app);
  registerCardRoutes(app);
  const scriptExporter =
    options.scriptExporter ?? makeExporterWithDb(() => getDb());
  registerScriptRoutes(app, options.scriptGenerator, scriptExporter);
  registerAuditRoutes(app);

  // 测试钩子：在 setErrorHandler 与所有生产路由之后注册，便于集成测试断言
  // 全局错误映射（仅当 buildServer 显式传入时启用；生产路径不受影响）。
  if (options.testRoutes) {
    options.testRoutes(app);
  }

  // 启动时初始化 DB + 种子
  app.addHook('onReady', async () => {
    const db = getDb();
    const fixtureDir =
      options.cardsFixtureDir ?? resolve(process.cwd(), 'fixtures', 'cards');
    const store = new CardStore(db);
    const existing = store.listActive();
    if (existing.length === 0) {
      try {
        store.seedFromDirectory(fixtureDir);
        app.log.info(
          { fixtureDir, count: store.listActive().length },
          'seeded fact cards',
        );
      } catch (error) {
        app.log.error({ err: error, fixtureDir }, 'fact card seeding failed');
      }
    } else {
      app.log.info({ activeCards: existing.length }, 'fact cards already present');
    }
  });

  return app;
}

export async function startServer(): Promise<FastifyInstance> {
  const app = await buildServer({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

  const port = Number(process.env.BFF_PORT ?? 3000);
  const host = process.env.BFF_HOST ?? '0.0.0.0';

  app.log.info(
    {
      port,
      host,
      dbPath: process.env.DB_PATH ?? resolve(process.cwd(), 'data', 'workbench.db'),
      apiKeyMode: process.env.BFF_API_KEY ? 'enforced' : 'dev-bypass',
      devAutoKey: process.env.BFF_API_KEY ? undefined : getDevAutoKey(),
      corsOrigin: process.env.BFF_CORS_ORIGIN ?? 'true (any)',
    },
    'BFF starting up',
  );

  await app.listen({ port, host });
  app.log.info(`BFF listening on http://${host}:${port}  ·  docs at /docs`);

  return app;
}

// 仅当文件被直接执行（tsx / node）时启动；被 import（测试）时只暴露 buildServer。
const invokedDirectly = import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  startServer().catch((error) => {
    console.error('BFF failed to start:', error);
    process.exit(1);
  });
}