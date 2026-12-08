# syntax=docker/dockerfile:1
# Build context: the repository root (see compose.yaml).

# Same Node release as the repo's devEngines pin, and the same Debian release as
# the Postgres image.
FROM node:26.14.0-bookworm-slim AS base
# Corepack can't launch pnpm 12 (ADR-0001), so install the pinned version directly.
RUN npm install --global pnpm@12.26.0
WORKDIR /repo

FROM base AS build
# Manifests first: the dependency layer is rebuilt only when they change, not on
# every source edit. packages/db's schema and Prisma config come along because
# its postinstall generates the Prisma client from them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma/ packages/db/prisma/
RUN pnpm install --frozen-lockfile --filter @outbox/server...
COPY tsconfig.base.json ./
COPY packages/contracts/ packages/contracts/
COPY packages/db/ packages/db/
COPY apps/server/ apps/server/
# Builds the workspace packages (contracts; db with its Prisma client) before the
# server, in dependency order.
RUN pnpm --filter @outbox/server... run build
# Production dependencies and compiled output only. --ignore-scripts: the Prisma
# client is already generated and compiled into @outbox/db's dist, and the
# Prisma CLI (a dev dependency) isn't installed here to run postinstall again.
RUN pnpm --filter @outbox/server deploy --prod --legacy --ignore-scripts /out

FROM node:26.14.0-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 3000
# Exec form, so node is PID 1 and receives SIGTERM directly.
CMD ["node", "--enable-source-maps", "dist/main.js"]
