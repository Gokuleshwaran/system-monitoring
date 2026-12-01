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

## Review rules

- At least **1 approving review** is required before merge.
- All required CI checks must pass. The required-check list is finalised after the CI pipeline story (SMD-8); until then the required check is `checks`.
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
- [ ] Require status checks to pass before merging, and require branches to be up to date. Required check: `checks` (update after SMD-8).
- [ ] Require conversation resolution before merging.
- [ ] Require linear history.
- [ ] Block force pushes and block deletion of `main`.
- [ ] Repository settings → General → Pull Requests: allow **squash merging only**, default commit message = pull request title.
- [ ] **Do not allow bypassing the above settings** (enable "Do not allow bypassing" / "Include administrators") if direct pushes by admins must also be rejected. With a single maintainer, leave bypass allowed only if you accept that the owner can merge their own pull requests and push directly.

## Code owners

`.github/CODEOWNERS` lists the default reviewers. Keep it in sync with the real team.
