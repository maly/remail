# syntax=docker/dockerfile:1
# ReMail Engine 0.1 (architecture §3, §15.3 WP6). Build context = repository root:
#   docker compose build            (compose.yaml)
#   docker build -f engine/Dockerfile -t remail-engine:0.1 .
# No build step for the server: Node >= 24 strips TypeScript types natively. The web UI is built in its own stage.
# Data (SQLite, tokens, artifacts) lives in the /data volume, never in the image layer.

ARG NODE_IMAGE=node:24-bookworm-slim

# ── web UI (engine/web, separate npm project) ──
FROM ${NODE_IMAGE} AS web
WORKDIR /app/engine/web
COPY engine/web/package.json engine/web/package-lock.json ./
RUN npm ci --no-audit --no-fund
# The UI imports types only (import type) from engine/src/types.ts.
COPY engine/src/types.ts /app/engine/src/types.ts
COPY engine/web/ ./
RUN npm run build

# ── production dependencies of the root workspace (express, google-auth-library, …) and the engine (ajv) ──
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY engine/package.json engine/package.json
RUN npm ci --omit=dev --workspaces --include-workspace-root --no-audit --no-fund && mkdir -p engine/node_modules

# ── runtime ──
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    ENGINE_DOCKER=1 \
    ENGINE_HOST=0.0.0.0 \
    ENGINE_PORT=3100 \
    ENGINE_DATA_DIR=/data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/engine/node_modules ./engine/node_modules
COPY package.json ./
# Reused modules of the test tool (src/gmail.js, message.js, mask.js, jev.js, …); src/server.js is never started.
COPY src ./src
COPY engine/package.json engine/tsconfig.json ./engine/
COPY engine/src ./engine/src
COPY engine/frozen ./engine/frozen
COPY --from=web /app/engine/web/dist ./engine/web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3100
# Host header must be a loopback name with the engine port (the server rejects anything else).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3100/api/status').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "engine/src/main.ts"]
