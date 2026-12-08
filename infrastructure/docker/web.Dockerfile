# Business portal or operations portal (Next.js). Build from the repository root:
#   docker build -f infrastructure/docker/web.Dockerfile \
#     --build-arg APP=business-web --build-arg APP_ENV=staging \
#     --build-arg API_URL=https://api.staging.example -t aurelius-business-web .
# APP is business-web (port 3001) or operations-web (port 3002). The two portals are separate
# images and separate deployments (operations has its own sessions, spec ch. 19).
# APP_ENV and API_URL are read at build time by next.config.ts (the /v1 proxy); with
# APP_ENV=production, API_URL must be https. BRAND_NAME (optional, DEC-01 provisional) is the name
# shown in the portal; Next.js writes it into the build, so a new name needs a new image.
FROM node:22-bookworm-slim AS build
ARG APP
ARG APP_ENV=development
ARG API_URL
ARG BRAND_NAME="AURELIUS PAY"
RUN test "$APP" = business-web || test "$APP" = operations-web
RUN corepack enable
WORKDIR /repo
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile \
 && APP_ENV="$APP_ENV" API_URL="$API_URL" NEXT_PUBLIC_BRAND_NAME="$BRAND_NAME" pnpm --filter "@aurelius/$APP" build \
 && pnpm --filter "@aurelius/$APP" deploy --legacy --prod /out/app \
 && cp -r "apps/$APP/.next" /out/app/.next \
 && rm -rf /out/app/.next/cache

FROM node:22-bookworm-slim
ARG APP
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 APP=$APP
COPY --from=build /out/app /app
USER node
WORKDIR /app
EXPOSE 3001 3002
CMD ["sh", "-c", "exec node_modules/.bin/next start --port $([ \"$APP\" = operations-web ] && echo 3002 || echo 3001)"]
