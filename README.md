# System Monitoring Dashboard

See CLAUDE.md and .claude/OPEN_DECISIONS.md.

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
