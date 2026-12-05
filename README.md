# System Monitoring Dashboard

[![ci](https://github.com/Gokuleshwaran/system-monitoring/actions/workflows/ci.yml/badge.svg)](https://github.com/Gokuleshwaran/system-monitoring/actions/workflows/ci.yml)

**New here, or picking the work up? Start with [docs/HANDOFF.md](docs/HANDOFF.md)** (what exists, how to set up, where to start). See CLAUDE.md and .claude/OPEN_DECISIONS.md. For the Git workflow, branch and commit naming, and review rules, see [CONTRIBUTING.md](CONTRIBUTING.md). For the Supabase environments and database migration workflow, see [docs/database/migrations.md](docs/database/migrations.md); the API contract design is in [docs/api/contracts.md](docs/api/contracts.md) and its change policy in [docs/api/versioning-policy.md](docs/api/versioning-policy.md). The shared packages in `packages/` are built to `dist` by `pnpm build` (`pnpm dev` in the web app builds them first); TypeScript and the tests use their source directly; the draft schema design is in [docs/database/erd.md](docs/database/erd.md).

## Tooling (TypeScript, lint, format)

All workspaces extend the root `tsconfig.base.json` (`strict: true`, no override allowed).
ESLint uses the root flat config (`eslint.config.mjs`); Prettier uses `.prettierrc.json` and `.prettierignore`.

| Command             | What it does                                                                    |
| ------------------- | ------------------------------------------------------------------------------- |
| `pnpm typecheck`    | `tsc --noEmit` in every workspace; fails on type errors such as implicit `any`. |
| `pnpm lint`         | ESLint, then `check:strict`, then `typecheck`. Non-zero exit on any failure.    |
| `pnpm check:strict` | Fails if a workspace tsconfig sets `strict: false` or skips the base config.    |
| `pnpm format:check` | Prettier check; non-zero if any file is unformatted.                            |
| `pnpm format`       | Prettier write; fixes formatting in place.                                      |

Unused variables and explicit `any` are reported by ESLint. Implicit `any` is reported by `tsc` (via `strict`), which `pnpm lint` runs.

## Testing

| Command              | What it does                                                                         |
| -------------------- | ------------------------------------------------------------------------------------ |
| `pnpm test`          | Vitest in every workspace (`vitest run`); non-zero exit if any test fails.           |
| `pnpm test:coverage` | Same, with v8 coverage written to each workspace's gitignored `coverage/` directory. |
| `pnpm test:e2e`      | Playwright smoke test for `apps/web` (starts `next dev` on port 3100 automatically). |

Each workspace has its own `vitest.config.ts`; the root `vitest.config.ts` runs them all as projects (`npx vitest run`).
First-time E2E setup needs the browser: `pnpm --filter @smd/web exec playwright install chromium`.
Unit tests live in `src/**/*.test.ts`; E2E specs live in `apps/web/e2e/`.

## Environment configuration

Each app validates its environment with Zod at startup (`src/config/env.ts`). An invalid or missing variable exits with code 1 and a message that names the variable but never prints its value. Copy the app's `.env.example` to `.env` and fill it in. `.env` files are gitignored; `.env.example` files hold placeholders only (a test rejects secret-looking values).

| App          | Variable                   | Required | Default                             | Notes                                                                                                                                        |
| ------------ | -------------------------- | -------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`   | `NODE_ENV`                 | no       | `development`                       | `development`, `test` or `production`.                                                                                                       |
| `apps/api`   | `API_PORT`                 | no       | `4000`                              | Integer 1-65535.                                                                                                                             |
| `apps/api`   | `LOG_LEVEL`                | no       | `info`                              | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.                                                                                |
| `apps/api`   | `WEB_ORIGINS`              | no       | none                                | Exact browser origins for CORS, comma separated, no wildcard.                                                                                |
| `apps/api`   | `TRUSTED_PROXIES`          | no       | none                                | Reverse proxies whose `X-Forwarded-*` headers are believed: IPv4 addresses or networks of /16 or smaller, comma separated.                   |
| `apps/api`   | `REQUIRE_HTTPS`            | no       | `true` in production                | `true` or `false`. Plain HTTP is answered `426 https_required` (the health probes excepted). Cannot be `false` in production.                |
| `apps/api`   | `SUPABASE_URL`             | yes      |                                     | Valid URL.                                                                                                                                   |
| `apps/api`   | `SUPABASE_JWT_SECRET`      | no       | none                                | **Secret**, legacy projects only (HS256); otherwise published keys are used.                                                                 |
| `apps/api`   | `DATABASE_URL`             | yes      |                                     | **Secret.** Pooler connection as the `smd_api` role (no service-role key).                                                                   |
| `apps/api`   | `DATABASE_CA_FILE`         | no       | none                                | PEM file with the pooler's CA; TLS verification is never off.                                                                                |
| `apps/api`   | `DATABASE_POOL_MAX`        | no       | `10`                                | Integer 1-20.                                                                                                                                |
| `apps/web`   | `NEXT_PUBLIC_API_BASE_URL` | no       | `http://localhost:4000`             | Public (inlined into the browser bundle). Validated at build.                                                                                |
| `apps/agent` | `API_BASE_URL`             | yes      |                                     | Must be an `https://` URL.                                                                                                                   |
| `apps/agent` | `AGENT_CA_FILE`            | no       | none                                | Extra PEM file of trusted CA certificates (a private CA). Verification is never switched off.                                                |
| `apps/agent` | `AGENT_CREDENTIAL_DIR`     | no       | `/var/lib/smd-agent/credentials`    | Linux and Docker: where the agent keeps its credential file (mode 0600 in a 0700 directory). See `docs/agent/credentials-and-enrollment.md`. |
| `apps/agent` | `AGENT_CREDENTIAL_FILE`    | no       | `/run/secrets/smd_agent_credential` | Linux and Docker: a mounted read-only credential file (a Docker secret).                                                                     |
| `apps/agent` | `LOG_LEVEL`                | no       | `info`                              | `debug`, `info`, `warn` or `error`.                                                                                                          |

Only `NEXT_PUBLIC_*` variables reach the browser. Secret scanning in CI is added in later stories.
