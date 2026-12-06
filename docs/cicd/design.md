# CI/CD, release, operations and documentation: design (E12-1, SMD-154)

Status: **approved on the owner's delegation (2026-12-06: "take the necessary decision on your own and complete the epic asap")**; recorded as decision Y in `.claude/OPEN_DECISIONS.md`. Where a decision needs an owner action or business input that cannot be delegated, it is marked **owner action**; nothing here modifies production or any cloud resource.

## 1. Baseline (what exists)

- One workflow, `.github/workflows/ci.yml`, on every pull request and on push to `main`: `format`, `lint` (eslint, strict, secret and service-role scans, typecheck), `typecheck`, `test`, `build` (builds, bundle check, Node tests of the scripts), `database` (pgTAP and API integration tests against a real Postgres), `agent-smoke` (Linux and Windows), `agent-package` (Linux and Windows archives and the service checks), `images`, `docker-agent`, `smoke` (the whole stack), `audit`. They run in parallel, about 12 minutes end to end.
- Actions are pinned by major tag (`@v4`). Permissions are `contents: read`. The repository is **public**, so GitHub's code scanning, secret scanning with push protection and dependency review are available at no cost.
- **`main` has no branch protection today** (the API answers 404). Pull requests are reviewed and merged by the owner by convention only. This is the first **owner action** (section 3).
- Images are built in CI but never published; there is no tag, release, changelog or GHCR publish; no migration or deployment pipeline. The agent version is `0.0.0` (`apps/agent/package.json`, kept equal to `version.ts` by a test).

## 2. The ten open items and the decisions

| #   | Item                          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Release model                 | Trunk-based on `main`. A release is the Git tag `vX.Y.Z` (SemVer) on a commit of `main`; **one version for the whole product** at first, taken from the tag; the release job refuses a tag that differs from the agent's `package.json` version. Hotfixes branch from the tag and merge back. The agent version and the API contract version are tracked separately in `docs/cicd/compatibility.md` (which agent versions each API version accepts).                                                         |
| 2   | Pipeline shape                | Pull requests and `main` run the current jobs plus `coverage` (E12-2). Target: PR feedback under 15 minutes (the slow Windows and image jobs run in parallel). A **nightly** run repeats the audit and a short simulator smoke against the Compose test stack. The long load and soak runs are manual (decision X), never in CI.                                                                                                                                                                             |
| 3   | Security scanning             | Fail on **high or critical** findings: dependency audit (exists), Trivy on the three images and the agent image (E12-3), CodeQL for JavaScript/TypeScript (public repo, free), dependency review on pull requests. A finding is excepted only in `.trivyignore` or an audit allowlist **with a reason and an expiry date**, and a script fails when an exception has expired. Secret scanning: GitHub push protection (owner action) plus the existing repository scan on every push.                        |
| 4   | How deployment reaches a host | **(c) no automated deploy in release 1: a documented, checked manual procedure** (`docs/cicd/deployment-procedure.md`). Option (a), an approval-gated SSH workflow, is designed (section 6) but **not built**: it needs a host credential stored as an environment secret, which the owner must approve once a host exists. (b), a self-hosted runner, is rejected for release 1 (a long-lived credential-bearing machine that executes pull request code).                                                  |
| 5   | Migration safety              | Migrations are applied **before** the new application version and must work with the previous version (additive: expand, then contract in a later release). Rollback is **forward-fix only**. A production migration needs a confirmed backup first and an approval in the GitHub Environment; a destructive migration (drop, rename, type change) needs the owner's explicit approval written in the pull request. The `migrate` workflow (E12-8) runs only by manual dispatch against a named environment. |
| 6   | Rollback limits               | Server rollback is the previous image tag (a variable in `.env`, then `docker compose up -d`). Agents are **never rolled back automatically**; the API keeps accepting previous agent contract versions (`versioning-policy.md`), so a server rollback does not strand agents. A rollback after an incompatible migration is not supported: it is a forward fix.                                                                                                                                             |
| 7   | Documentation home            | Markdown in the repository is the source of truth, reviewed in pull requests. No Confluence publishing now.                                                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | API documentation             | **A reference generated from the shared contracts by a small script (no new dependency), with a CI check that the committed file is current** (`docs/api/reference.md`), beside the hand-written `contracts.md` for the rules and examples. OpenAPI is not adopted: it needs a new dependency and a second description of the API, against decision N.                                                                                                                                                       |
| 9   | Backup and recovery           | Supabase managed backups; whether point-in-time recovery is included depends on the plan (**owner action: confirm the plan**). Working targets **RPO 24 hours, RTO 4 hours** (as proposed; business input still welcome). A restore drill into a fresh project is a run book (E12-12). Agent queues are not backed up (they are buffers). Compose host state (`state/proxy-data`, the `.env`) is backed up by the operator.                                                                                  |
| 10  | Monitoring the platform       | Our own agent on the Compose host; the health endpoints (`/api/v1/health`, `/api/v1/ready`, the worker's `/healthz`); an external uptime check on `/api/v1/ready` (**owner action: pick the service**); structured JSON logs with rotation (already in Compose). Alerts on the platform itself are the dashboard's own offline and resource alerts for the host's agent.                                                                                                                                     |

## 3. Required checks and repository settings (owner action)

Branch protection for `main` (Settings, Branches, or `gh api`): require a pull request; require these status checks to pass and the branch to be up to date: `format`, `lint`, `typecheck`, `test`, `build`, `database`, `agent-smoke (ubuntu-latest)`, `agent-smoke (windows-latest)`, `agent-package (ubuntu-latest)`, `agent-package (windows-latest)`, `images`, `docker-agent`, `smoke`, `audit`, plus (after E12-2 and E12-3) `coverage`, `trivy`, `codeql` and `dependency-review`; no force pushes; no deletions; one review. Also enable: secret scanning and push protection, Dependabot alerts and security updates, and the `production` GitHub Environment with a required reviewer (E12-7). I do not change these settings myself: they are repository administration. The exact `gh api` commands are in `docs/cicd/repository-settings.md`.

## 4. Pipeline

```text
pull request / push to main
   |-- format  lint  typecheck  test  build ------------------------------ fast checks
   |-- database (ephemeral Postgres: pgTAP + API integration)
   |-- agent-smoke  agent-package (Linux, Windows)  docker-agent
   |-- images ---- trivy ---- (images built, scanned, never published from a PR)
   |-- smoke (whole stack)   audit   codeql   dependency-review   coverage
   v
 merge to main (owner)  ->  same jobs on main
nightly: audit + simulator smoke on the Compose stack
tag vX.Y.Z on main  ->  release workflow:
   verify tag == version, all checks green on the commit
   -> build and scan images -> publish to GHCR (tags: vX.Y.Z and the commit SHA, never latest) + SBOM + attestation
   -> build agent archives (Linux, Windows) + SHA256SUMS + attestation -> draft GitHub release with the changelog
owner publishes the release, then deploys by hand (migrate, then images)  [option (a) later]
```

## 5. Release process, step by step

1. All planned pull requests merged; `main` green; no open S1 or S2 (`strategy.md`).
2. Update the version (agent `package.json` and `version.ts`) and the changelog in a pull request; merge.
3. Tag the merge commit `vX.Y.Z` (annotated) and push the tag (**owner**).
4. The release workflow builds, scans, publishes and drafts the release; read its result, never skip a failed scan.
5. Back up (confirmed), apply migrations with the `migrate` workflow against the target environment (production needs the approval), then follow `deployment-procedure.md`.
6. Verify with the deployment checklist and the smoke test; announce.

## 6. Option (a), designed but not built

A `deploy` workflow with `workflow_dispatch` (input: tag), `environment: production` (required reviewer), SSH with a deploy key stored as an environment secret, running `docker compose pull && up -d --wait` on the host and then the smoke test. It is built when the owner has a host and approves storing the credential. Until then every step is the manual procedure.

## 7. Rollback outline

Server: set the previous `SMD_VERSION`, `docker compose --env-file .env up -d --wait`, run the smoke test. Database: no automatic rollback; forward-fix migration, or restore from backup if data is damaged (E12-12). Agents: untouched (they are upgraded by the admin; a bad agent release is withdrawn by pulling the release and publishing a fixed version). A drill (E12-10) rolls a test stack back and forward once.

## 8. Build order

E12-1 (this) then, in batches: E12-2, E12-3, E12-7 (checks, scans, environments); E12-4, E12-5, E12-6 (publish, version, agent artifacts); E12-8, E12-9, E12-10 (migration workflow, deployment procedure, rollback drill run book); E12-11, E12-12 (operations, backup and recovery); E12-13 to E12-18 (the documentation set and its verification). Stories that need a host, an account or the owner (settings, plan, drill) deliver the code or run book and state what is not verified.
