# syntax=docker/dockerfile:1
# The dashboard (E10-8, decision W): the Next.js standalone server in a non-root distroless image. The public
# settings (NEXT_PUBLIC_API_BASE_URL, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY) are read when the
# container starts, not at build, so one image serves every environment. CSP_MODE=enforce turns the policy on.
#   docker build -f infrastructure/docker/web.Dockerfile -t smd-web .
ARG BUILD_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILD_IMAGE} AS build
ENV HUSKY=0 CI=true NEXT_TELEMETRY_DISABLED=1
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @smd/web...
RUN pnpm --filter "@smd/web^..." build && pnpm --filter @smd/web build

FROM ${RUNTIME_IMAGE} AS web
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.source="https://github.com/Gokuleshwaran/system-monitoring"
WORKDIR /app
COPY --from=build --chown=65532:65532 /repo/apps/web/.next/standalone/ /app/
COPY --from=build --chown=65532:65532 /repo/apps/web/.next/static /app/apps/web/.next/static
COPY --from=build --chown=65532:65532 /repo/infrastructure/docker/healthcheck.mjs /app/healthcheck.mjs
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
USER 65532:65532
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "http://127.0.0.1:3000/login"]
CMD ["apps/web/server.js"]
