# syntax=docker/dockerfile:1
# The Linux Docker agent (E10-5, decision W). Least privilege: distroless Node 22, fixed non-root user (65532), no
# shell, no secret. It is meant to run with the reviewed settings of docs/packaging/docker-agent.md: the host network
# namespace, the host's /proc read-only at /host/proc, only the host paths you list mounted read-only, a read-only
# root file system, all capabilities dropped, no-new-privileges. Without the host view the agent REFUSES to start
# (see apps/agent/src/lifecycle/host-view-check.ts), so a misconfigured container never reports itself as the host.
#   docker build -f infrastructure/docker/agent.Dockerfile -t smd-agent .
ARG BUILD_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILD_IMAGE} AS build
ENV HUSKY=0 CI=true
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @smd/agent...
RUN pnpm --filter "@smd/agent^..." build && pnpm --filter @smd/agent build
RUN pnpm --filter @smd/agent --prod deploy /out
# The state directory exists in the image, owned by the agent's user, so a new named volume starts with the right
# owner and the right modes (the agent refuses a directory others can reach).
RUN mkdir -p /state/queue /state/credentials && chmod 0700 /state /state/queue /state/credentials

FROM ${RUNTIME_IMAGE} AS agent
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.source="https://github.com/Gokuleshwaran/system-monitoring"
WORKDIR /app
COPY --from=build --chown=65532:65532 /out/ /app/
COPY --from=build --chown=65532:65532 /state /var/lib/smd-agent
# AGENT_RUNTIME tells the agent it is in a container, so it checks the host view at start. AGENT_HOST_PROC and
# AGENT_DISK_PATHS are deliberately NOT set here: the admin supplies them with the mounts, and a missing one stops the agent.
ENV NODE_ENV=production \
    AGENT_RUNTIME=docker \
    AGENT_QUEUE_DIR=/var/lib/smd-agent/queue \
    AGENT_CREDENTIAL_DIR=/var/lib/smd-agent/credentials
USER 65532:65532
VOLUME ["/var/lib/smd-agent"]
CMD ["dist/index.js"]
