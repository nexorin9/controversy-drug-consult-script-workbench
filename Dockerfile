# syntax=docker/dockerfile:1.7
#
# 多阶段构建：
#   deps    — 缓存 npm install（含 devDeps：tsx / vite / vitest 等运行时仍需要的 TS 解释器）
#   build   — 跑 `npm run build`（tsc --noEmit + vite build → dist/）
#   runtime — node:20-bookworm-slim + 必要工具 + 生产产物，USER node
#
# 端口：3000（BFF Fastify）/ 5173（Vite preview，托管 dist/ SPA）
# HEALTHCHECK 走 /health（Fastify onReady 后挂载的存活端点）
# 数据卷：/app/data（SQLite + 审计日志外置，便于 docker volume 持久化）

ARG NODE_VERSION=20-bookworm-slim

# ---------- Stage 1: deps ----------
FROM node:${NODE_VERSION} AS deps
WORKDIR /app

COPY package.json package-lock.json ./
# 启用 BuildKit 缓存（需 DOCKER_BUILDKIT=1）以加速二次构建
RUN --mount=type=cache,target=/root/.npm \
    npm ci --include=dev --no-audit --no-fund

# ---------- Stage 2: build ----------
FROM node:${NODE_VERSION} AS build
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# typecheck + Vite 构建前端到 dist/
RUN npm run build

# ---------- Stage 3: runtime ----------
FROM node:${NODE_VERSION} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    NPM_CONFIG_LOGLEVEL=warn \
    BFF_PORT=3000 \
    BFF_HOST=0.0.0.0 \
    BFF_CORS_ORIGIN=true \
    DB_PATH=/app/data/workbench.db \
    LOG_LEVEL=info \
    OLLAMA_URL=http://ollama:11434 \
    MODEL_NAME=qwen2.5:7b \
    TTL_DAYS=180

# 必要工具：curl 给 HEALTHCHECK；tini 给 PID 1 信号转发
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 拷贝生产产物
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/src ./src
COPY --from=build /app/config ./config
COPY --from=build /app/fixtures ./fixtures
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/tsconfig.json ./tsconfig.json
COPY --from=build /app/vite.config.ts ./vite.config.ts

# node 镜像自带非 root `node` 用户；准备数据/日志目录并交给 node
RUN mkdir -p /app/data /app/logs \
    && chown -R node:node /app

USER node

EXPOSE 3000 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/health || exit 1

# 同时拉起 Fastify BFF（3000）与 Vite preview（5173 托管 dist/ SPA）
# 两者在同一容器内通过 127.0.0.1 通信；用 tini 兜底 PID 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "node --import tsx/esm src/backend/server.ts & exec npx vite preview --host 0.0.0.0 --port 5173 --outDir dist --strictPort"]