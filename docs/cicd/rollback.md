# Rollback strategy and drill (E12-10)

Decision Y: server rollback is the **previous image tag**; the database is **forward-fixed**; agents are **never rolled back automatically**.

## 1. What can be rolled back

| Part                | How                                                                                                                                                                                                                 | Limit                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Web, API, worker    | Set the previous `SMD_VERSION` in `.env`; `docker compose --env-file .env up -d --wait`; smoke test                                                                                                                 | Works while the database still works with the old version: migrations are additive, so it normally does |
| Database            | **No rollback.** Fix forward with a new migration; if data is damaged, restore from backup (`backup-and-recovery.md`)                                                                                               | Restoring loses data after the backup (RPO)                                                             |
| Agents              | Not automatic. A bad agent release is withdrawn (mark the GitHub release as pre-release or delete it) and a fixed version is released; admins roll an agent back by hand (`docs/packaging/upgrade-and-rollback.md`) | The queue schema must be the same in both agent versions (a test guards the page)                       |
| Proxy configuration | The Caddyfile is in the repository: check out the previous tag's file                                                                                                                                               | Certificates live in `state/proxy-data` and are untouched                                               |

A rollback after a **destructive** migration is not supported by design; that is why destructive migrations need the owner's approval and a confirmed backup.

## 2. Procedure

1. Decide (owner or on-call): the symptom, the version that was running before, and whether a migration was applied with the new version.
2. If a migration was applied: confirm the previous version works with it (additive migrations: yes; if unsure, fix forward instead).
3. Set `SMD_VERSION` to the previous version; `docker compose --env-file .env up -d --wait`.
4. Run `node infrastructure/scripts/smoke-test.mjs` and the checklist.
5. Record what happened (cause, versions, times) and open a Bug linked to the story; fix forward and release again.

## 3. The drill (run once on a test stack before release 1, and after any change to this procedure)

On the local full stack (`docs/testing/test-environment.md`), with two versions available (`SMD_VERSION=A` the older, `B` the newer; images built locally with `compose.dev.yml` if nothing is published):

1. Bring the stack up on A, run the smoke test; note the machine list.
2. Apply B's migrations (`supabase db push` on the local database), set `SMD_VERSION=B`, `up -d --wait`, smoke test.
3. Run the simulator for two minutes (`docs/testing/load-and-soak.md`) so there is data.
4. **Roll back:** set `SMD_VERSION=A`, `up -d --wait`. Expected: healthy; the smoke test passes; the simulated machines and their data are still there; no error in the API log about a missing column.
5. **Roll forward:** `SMD_VERSION=B` again; healthy; smoke test passes.
6. Record the time each step took (the recovery time), the commit of A and B, and anything that failed.

Pass: every step as expected, rollback and roll forward each under ten minutes, no data lost. A failure is a defect (S1 if data is lost) before release.

## 4. Verified and not verified

Not verified: the drill has not been run; it is executed in the consolidated test phase. The reasoning about additive migrations is covered by the migration rules and their checks (`migrations-pipeline.md`), not by a test of a real rollback.
