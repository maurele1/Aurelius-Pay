# API (services/api). Build from the repository root:
#   docker build -f infrastructure/docker/api.Dockerfile -t aurelius-api .
# The image carries no secret and no environment choice: APP_ENV, DATABASE_URL, PIN_PEPPER and
# the other settings come from the platform at run time (see .env.example). With
# APP_ENV=production the API refuses to start while a simulated connector or a placeholder
# price is active.
FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @aurelius/api build \
 && pnpm --filter @aurelius/api deploy --legacy --prod /out/services/api \
 && cp -r services/api/dist /out/services/api/dist

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
# Migrations and seeds are read from database/ at the repository root (migrate.ts).
COPY --from=build /out/services/api /app/services/api
COPY database /app/database
USER node
WORKDIR /app/services/api
EXPOSE 3000
# Migrations are a separate deployment step: node dist/database/migrate-cli.js
CMD ["node", "dist/main.js"]
