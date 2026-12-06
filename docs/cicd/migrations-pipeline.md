# The database migration pipeline (E12-8)

Decision Y. Migrations are applied by a **manual, gated workflow**, never at container start and never automatically.

## 1. Rules

- A migration is **additive** and works with the previous application version: expand first (add a column, table or function), switch the code in a release, remove the old thing in a **later** release (contract). A release's migrations are applied **before** its images start.
- **Forward-fix only.** A wrong migration is fixed by a new migration; nothing is reverted. Restoring data is the backup's job (`backup-and-recovery.md`).
- File names are `YYYYMMDDHHMMSS_snake_case.sql`, unique timestamps (`check-migrations.mjs` checks all of them).
- A **destructive** migration (drop table, column, schema, function, view or constraint; a column type change; a rename; truncate; delete of rows; `set not null`) needs the owner's explicit approval written in the pull request and the input `destructive_approved` at run time. The check lists each such statement with its line.
- A **production** push needs a confirmed backup (input `backup_confirmed`, set only after checking the backup) and the approval of the `production` Environment's required reviewer.

## 2. Running it

Actions, `migrate`, Run workflow:

| Input                  | Meaning                                                                          |
| ---------------------- | -------------------------------------------------------------------------------- |
| `environment`          | `dev` or `production` (a GitHub Environment holding the project's secrets)       |
| `since`                | The git ref of the last release (the tag): migrations added since it are scanned |
| `dry_run`              | `true` (default) lists what would be applied and changes nothing                 |
| `backup_confirmed`     | Production only                                                                  |
| `destructive_approved` | Only with the owner's approval of what the check printed                         |

Jobs: **validate** (names, destructive scan, every migration on a fresh local database, the pgTAP suite) then **apply** (waits for the Environment's reviewer on production; `supabase link`, a dry run that is always shown, then `supabase db push` unless `dry_run`). After a real push: read the log, check `app.maintenance_log` and run the smoke test (`deployment-procedure.md`).

By hand (the way `docs/database/migrations.md` records for the dev project): `pnpm exec supabase link --project-ref <ref>`, `pnpm exec supabase db push --dry-run`, then `pnpm exec supabase db push`.

## 3. Verified and not verified

Verified in CI: the naming and destructive-statement rules (unit tests), and that every migration applies to a fresh database with all pgTAP tests passing (job `database`). **Not verified:** the `migrate` workflow itself has never run: it needs the Environments and secrets, which are owner actions (`environments-and-secrets.md`). The destructive scan is a text scan: a destructive effect hidden in dynamic SQL is not found, so review the migration in the pull request as well.
