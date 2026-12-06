---
name: testing-devops
description: Use when creating tests, CI workflows, Docker builds, release pipelines, deployment, or operational checks.
---

# Testing and DevOps skill

## Development direction

- TypeScript monorepo; pnpm workspaces (approved). Node 22 LTS, Vitest, Playwright, ESLint + Prettier, Husky.
- Apps: Next.js web, Express API, monitoring agent.
- Shared packages: types, validation, API contracts.
- Supabase migrations are version-controlled.
- Docker for reproducible builds and supported deployment paths.
- GitHub branches, pull requests, and GitHub Actions.

## Test coverage

Include:
- Unit tests for collectors, normalization, validation, analysis rules.
- Agent integration tests for SQLite queue, retry, batching, and shutdown.
- API tests for agent authentication, enrollment, IP validation, idempotent ingestion, authorization, and error responses.
- Database tests for IP primary key, foreign keys, duplicate IP behavior, retention, RLS, and historical data preservation.
- Frontend tests for machine selection, IP-based navigation, stale data, unavailable metrics, charts, and process views.
- End-to-end test for an agent -> API -> database -> dashboard vertical slice.

## CI checks

Proposed checks:
- Formatting.
- Lint.
- Type checking.
- Unit/integration tests.
- Build verification.
- Dependency/security scanning.
- Migration validation where practical.

Do not claim checks passed unless they were actually run. Do not deploy or modify production resources without explicit approval.

## Release and operations

Approved: Docker Compose on a single VM/host (provider chosen later), GHCR registry, GitHub Actions with tagged releases, Supabase dev + prod projects, secrets in GitHub Environments and host env/Docker secrets, Supabase CLI migrations as a gated step, rollback = previous image tag + forward-fix migrations. Load target to validate: 100 agents at default intervals. Backups, logging/monitoring and disaster recovery details are defined in the operations stories.

## Test strategy (decision X)

Read `docs/testing/strategy.md` before testing work: levels per epic, the 80% gate for critical modules only, the load and soak environment (local, never production), the Node simulator (no k6), severity S1 to S4, the Bug linking rule and the release exit criteria. Tests are written with the code and executed in the consolidated phase; a case that was not run is reported as not run.

## CI/CD and release (decision Y)

Read `docs/cicd/design.md` before pipeline, release or deployment work: the required-check list, the tag-based release, scanning policy with expiring exceptions, manual deployment in release 1, forward-fix migrations, and what stays an owner action. Never change repository settings, environments or production resources without the owner.
