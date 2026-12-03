# Contributing

We use **trunk-based development**: `main` is always releasable, and all work lands through short-lived branches and reviewed pull requests. Every change is traceable to a Jira ticket (project key `SMD`).

## Workflow

1. Pick or create a Jira ticket (for example `SMD-6`). Move it to _Development In Progress_.
2. Branch from an up-to-date `main`.
3. Make small, focused commits. Keep the branch short-lived (aim for days, not weeks).
4. Run the checks locally (see below), then open a pull request into `main`.
5. Get review, address comments, and **squash merge**. Delete the branch after merging.

Never push directly to `main`.

## Branch naming

```text
<type>/SMD-<number>-<short-description>
```

- `type` is one of `feature`, `fix`, `chore`, `docs`, `test`.
- Use lowercase words separated by hyphens.
- Examples: `feature/SMD-6-contributing`, `fix/SMD-42-queue-overflow`.

## Commit and pull request titles

```text
SMD-<number>: <short summary in the imperative mood>
```

- Example: `SMD-6: Add contributing guide and PR template`.
- Use the same format for the PR title. Because we squash merge, the PR title becomes the single commit on `main`.
- Put details in the PR description, not in the title.
- Never commit secrets, `.env` files, or tokens. Only `.env.example` files with placeholders are tracked.

## Before opening a pull request

Run from the repository root:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

All of these must pass. Add or update tests for the behaviour you change, and update the documentation where needed.

## Local git hooks

[Husky](https://typicode.github.io/husky/) installs the hooks automatically when you run `pnpm install` (the root `prepare` script sets `core.hooksPath` to `.husky/_`).

| Hook         | Runs                                                                                                                                     | Purpose                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `pre-commit` | `lint-staged`: Prettier (writes fixes) and ESLint (`--max-warnings=0`) on staged `*.ts, *.tsx, *.js, *.mjs`; Prettier on json/md/yml/css | Catch format and lint problems on your change |
| `pre-push`   | `pnpm typecheck` and `pnpm test` (unit tests)                                                                                            | Catch type errors and broken tests            |

- A failing hook blocks the commit or push and prints the error. Fix the problem and try again.
- Prettier fixes are re-staged automatically. ESLint only reports; fix lint errors yourself.
- E2E tests and the build run in CI only.
- **CI is the authoritative gate.** It runs the same checks (format check, lint, typecheck, test, build) on every pull request, so bypassing hooks with `git commit --no-verify` or `git push --no-verify` does not get a change past review. Skip hooks only in an emergency.
- Set `HUSKY=0` to disable hooks temporarily. If hooks do not run, re-run `pnpm install` and check `git config core.hooksPath`.

## Review rules

- At least **1 approving review** is required before merge.
- All required CI checks must pass. The required checks are the CI jobs: `format`, `lint`, `typecheck`, `test`, `build`, `audit` and `database`.
- All review conversations must be resolved.
- Keep pull requests small and focused on one ticket. Link the Jira key in the PR template.
- Authors do not merge with failing checks or unresolved comments.
- Squash merge only. Do not force-push to `main`.

## Definition of Done

A ticket is done when:

- Implementation is completed.
- Relevant tests pass.
- The change is reviewed and merged.
- Documentation is updated where required.
- The ticket's acceptance criteria are verified.

The pull request template repeats this checklist.

## Branch protection settings for `main`

These settings are applied in GitHub by a repository admin (Settings → Branches → Branch protection rules → `main`). They are not stored in the repository.

- [ ] Require a pull request before merging.
- [ ] Require approvals: **1**. Dismiss stale approvals when new commits are pushed.
- [ ] Require status checks to pass before merging, and require branches to be up to date. Required checks: `format`, `lint`, `typecheck`, `test`, `build`, `audit`, `database` (the CI jobs in `.github/workflows/ci.yml`; add `database` to the branch protection rule once the job has run).
- [ ] Require conversation resolution before merging.
- [ ] Require linear history.
- [ ] Block force pushes and block deletion of `main`.
- [ ] Repository settings → General → Pull Requests: allow **squash merging only**, default commit message = pull request title.
- [ ] **Do not allow bypassing the above settings** (enable "Do not allow bypassing" / "Include administrators") if direct pushes by admins must also be rejected. With a single maintainer, leave bypass allowed only if you accept that the owner can merge their own pull requests and push directly.

## Database migrations

Schema changes are versioned SQL migrations in `supabase/migrations/`, created with `pnpm exec supabase migration new <name>` and wrapped in a transaction. Never edit an applied migration; fix forward with a new one. Never make schema changes by hand on dev or prod. See [docs/database/migrations.md](docs/database/migrations.md).

## Code owners

`.github/CODEOWNERS` lists the default reviewers. Keep it in sync with the real team.
