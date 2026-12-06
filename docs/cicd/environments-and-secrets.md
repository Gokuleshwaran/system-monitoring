# GitHub Environments, secrets and configuration (E12-7)

Decisions K and Y: secrets live in **GitHub Environments** (for the pipelines) and in the host's environment or Docker secret files (for the running stack). Nothing secret is in the repository, in a log or in an image. A pipeline never prints a secret (GitHub masks registered secrets; the workflows never `echo` one and never trace a step that has a secret).

## 1. Environments

| Environment  | Used by                                                                                                | Protection                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| (none)       | Pull request and `main` CI: needs **no secret** (an ephemeral local database, public images and tools) | n/a                                                               |
| `dev`        | The `migrate` workflow against the development Supabase project                                        | Optional reviewer                                                 |
| `production` | The `migrate` workflow against production and any future deploy                                        | **Required reviewer (owner)**; branches `main` and tags `v*` only |

Workflows triggered from forks never receive secrets (GitHub's default); this repository's CI therefore must not depend on any.

## 2. Secrets and variables (the complete list)

| Name                                     | Kind      | Environment         | Used for                                                                                                                                | Holder and rotation                       |
| ---------------------------------------- | --------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `SUPABASE_ACCESS_TOKEN`                  | secret    | `dev`, `production` | The Supabase CLI in the `migrate` workflow                                                                                              | Owner; rotate yearly and on any suspicion |
| `SUPABASE_PROJECT_REF`                   | variable  | `dev`, `production` | Which project the migration targets (not secret)                                                                                        | Owner                                     |
| `SUPABASE_DB_PASSWORD`                   | secret    | `dev`, `production` | The migration connection (the project's owner role)                                                                                     | Owner; rotate with the project password   |
| `GITHUB_TOKEN`                           | automatic | all                 | Publishing images and release artifacts in the release workflow only (`packages: write`, `contents: write`, `id-token`, `attestations`) | GitHub, per run                           |
| (future) `DEPLOY_SSH_KEY`, `DEPLOY_HOST` | secret    | `production`        | Only if option (a) of decision Y is built; **not created**                                                                              | Owner approval first                      |

On the **host** (not in GitHub): `DATABASE_URL`, `WORKER_DATABASE_URL` and `SUPABASE_JWT_SECRET` as Docker secret files (`infrastructure/compose/secrets/README.md`), and `.env` with the non-secret settings. These never pass through GitHub.

## 3. Rules

- Environment secrets are readable only by jobs that name the environment; a `production` job waits for the reviewer.
- A new secret is added to the table above first (name, purpose, holder, rotation), then created.
- Rotating: create the new value, update the Environment (or the host file), run the dependent workflow once, then revoke the old value.
- A leaked secret is rotated at once; the trail is the Environment's deployment history and the repository's audit log.
- The service-role key is never a pipeline secret: no part of the system uses it (the API connects with a least-privilege role).

## 4. Verified and not verified

Verified: the CI of pull requests uses no secret. **Not verified:** the Environments, the reviewer rule and the secrets do not exist yet (owner action, `repository-settings.md`); the `migrate` workflow that uses them is first exercised when they do.
