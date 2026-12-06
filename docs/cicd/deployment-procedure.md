# Deployment procedure (E12-9): manual in release 1

Decision Y: **no automated deployment in release 1.** Deployment is this checked procedure, run by an operator who has access to the host. The approval-gated workflow (option (a) of the design) is not built: it needs a host credential stored as an environment secret, which the owner must approve once a host exists. Nothing in the pipelines connects to a server.

Prerequisites: the host from `docs/packaging/compose-stack.md` (Docker, the `infrastructure/compose` directory, `.env`, the three secret files, the state directories owned by uid 65532); a published release (`release-process.md`); a confirmed backup for an upgrade.

## 1. First install

1. Follow `docs/packaging/compose-stack.md` section 1 and `docs/packaging/deployment-checklist.md` from the top: `.env` (set `SMD_IMAGE_OWNER`, `SMD_VERSION` to the release version, `SMD_DOMAIN`, the Supabase URL and the public sign-in values), secrets, state directories.
2. Apply the migrations first (`migrations-pipeline.md`): the database must be at least at the release's schema.
3. `docker compose --env-file .env up -d --wait`.
4. Run the checklist of `deployment-checklist.md` and `node infrastructure/scripts/smoke-test.mjs`.

## 2. Upgrade

| Step | Do                                                                                                                         | Check                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1    | Read the release notes and `CHANGELOG.md`; look for migrations and destructive ones                                        | Notes read                                                                           |
| 2    | Confirm a backup (`backup-and-recovery.md`)                                                                                | Backup confirmed (name, time)                                                        |
| 3    | Apply the migrations with the `migrate` workflow (or by hand), dry run first                                               | Dry run lists the expected migrations; apply log is clean                            |
| 4    | Set `SMD_VERSION=<new>` in `.env`; `docker compose --env-file .env pull`; `docker compose --env-file .env up -d --wait`    | Every service `healthy`                                                              |
| 5    | `node infrastructure/scripts/smoke-test.mjs` and the checklist; watch `docker compose logs -f api worker` for five minutes | Smoke passes; worker logs `Evaluation cycle finished` every 15 s; no repeated errors |
| 6    | Note the version, the time and who did it (`docs/cicd/operations.md` change log)                                           | Recorded                                                                             |

If any check fails: stop and follow `rollback.md`. Agents are upgraded separately by their administrators (`docs/packaging/upgrade-and-rollback.md`); a server upgrade never needs an agent upgrade at the same time (`compatibility.md`).

## 3. Verified and not verified

Verified in CI: the images start under the reviewed hardening, the stack comes up behind the proxy and a real agent enrolls (`smoke`). **Not verified:** this procedure has not been followed on a real host; pulling published images from GHCR has not happened (nothing is published yet); the deployment checklist has not been reviewed by someone who did not write it (SMD-139).
