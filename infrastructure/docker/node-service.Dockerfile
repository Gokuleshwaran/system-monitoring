# syntax=docker/dockerfile:1
# The API and the evaluation worker (E10-7, decision W). One build, two targets:
#   docker build -f infrastructure/docker/node-service.Dockerfile --target api    -t smd-api .
#   docker build -f infrastructure/docker/node-service.Dockerfile --target worker -t smd-worker .
# Multi-stage: the build stage has pnpm and the whole workspace; the runtime stage is distroless Node 22, runs as a
# non-root user, holds production dependencies only and no secret. Configuration comes from the environment (or
# `*_FILE` secrets) when the container starts. Base images are pinned by digest (see docs/packaging/images.md).
ARG BUILD_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILD_IMAGE} AS build
ENV HUSKY=0 CI=true
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @smd/api...
RUN pnpm --filter "@smd/api^..." build && pnpm --filter @smd/api build
RUN pnpm --filter @smd/api --prod deploy /out

FROM ${RUNTIME_IMAGE} AS runtime-base
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.source="https://github.com/Gokuleshwaran/system-monitoring"
WORKDIR /app
COPY --from=build --chown=65532:65532 /out/ /app/
COPY --from=build --chown=65532:65532 /repo/infrastructure/docker/healthcheck.mjs /app/healthcheck.mjs
ENV NODE_ENV=production
USER 65532:65532

FROM runtime-base AS api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "http://127.0.0.1:4000/api/v1/ready"]
CMD ["dist/index.js"]

FROM runtime-base AS worker
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "http://127.0.0.1:4100/healthz"]
CMD ["dist/worker/index.js"]
