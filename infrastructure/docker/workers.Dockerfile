# Workers (services/workers): outbox, timeouts, ledger check, purge. Build from the repository root:
#   docker build -f infrastructure/docker/workers.Dockerfile -t aurelius-workers .
# No secret in the image; settings come from the platform at run time.
FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @aurelius/workers build \
 && pnpm --filter @aurelius/workers deploy --legacy --prod /out/services/workers \
 && cp -r services/workers/dist /out/services/workers/dist

FROM node:22-bookworm-slim
ENV NODE_ENV=production
COPY --from=build /out/services/workers /app/services/workers
USER node
WORKDIR /app/services/workers
CMD ["node", "dist/main.js"]
