# Test environments and synthetic test data (E11-2, SMD-142)

Decision X (`docs/testing/strategy.md`): load and soak run on a local stack on a dedicated machine, never on production. This page is the run book for the environments and for the synthetic data. The simulator that uses this data is E11-3.

## 1. The three environments

| Environment                  | What it is                                                                                                                               | Used for                                                    | Where it lives                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------- |
| Ephemeral CI stack           | A fresh Postgres (`database` job) and the three real images behind the real proxy (`smoke` job), created and destroyed per run           | Every pull request                                          | `.github/workflows/ci.yml`               |
| Local development database   | `supabase start` (Postgres on port 54322) with the migrations and `supabase/seed.sql`                                                    | Backend, database and integration work                      | Any developer machine                    |
| Local full stack (test host) | Local Supabase **plus** the real web, API and worker images in Compose (`compose.smoke.yml` is the base), on one dedicated machine or VM | E11-4 to E11-8, E11-10: vertical slice, failure, load, soak | The dedicated test machine (Docker host) |

Rules for all three: no production data, no production credentials, no cloud project. Addresses and host names come only from `@smd/test-data` (below).

## 2. Local full stack, step by step

On the dedicated machine (Docker running, repository checked out, `pnpm install` done):

```sh
pnpm exec supabase start                 # local Postgres (54322), Auth and API
pnpm exec supabase db reset              # migrations + supabase/seed.sql: the known starting state
# secrets for the stack: three files, owner uid 65532, mode 0400 (infrastructure/compose/secrets/README.md)
cd infrastructure/compose
docker compose -f compose.yml -f compose.smoke.yml --env-file .env up -d --wait
```

`compose.smoke.yml` puts the API and the worker on the host network **because the pool refuses a non-TLS remote database** and the local one has no TLS; the same file is what the CI `smoke` job uses, so the test stack and CI behave alike. The local database passwords in the seed are public development values and the API refuses them in production mode.

**Reset between runs.** `pnpm exec supabase db reset` returns the database to the seeded state. Run it before every test run that needs a known state; the integration tests are written not to depend on an empty database, but load, soak and accuracy runs must start from a reset. Stop and remove the containers with `docker compose down -v`.

## 3. Synthetic data: `@smd/test-data`

A private workspace package (`packages/test-data`, no external dependency). Everything is generated from a **seed**, so a run can be repeated exactly.

| Piece                                     | What it gives                                                                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `generateMachines({ count, seed })`       | Machines with an address from the documentation ranges, an invented `sim-<os>-NNN` host name, "Example CPU" hardware, disks, NICs, optional GPU |
| `createMetricModel(machine, { bursts })`  | A pure function of machine and time: fast, slow and per-device samples in the A3 shape; optional CPU bursts for alert scenarios                 |
| `buildMetricsBatch(...)`                  | An A3 batch at the default cadences (fast 2 s, slow 5 s, devices 30 s) that the real schema accepts                                             |
| `topSnapshot`, `processInventory`         | A4 top lists and A5 inventories with generic program names                                                                                      |
| `enrollFields(machine)`                   | The A1 enroll fields (the token is supplied by the caller)                                                                                      |
| `findUnsafeValues`, `assertSyntheticOnly` | The **data safety scan**                                                                                                                        |

### Data safety rules (enforced, not just stated)

- Addresses only from `192.0.2.0/24`, `198.51.100.0/24` and `203.0.113.0/24` (RFC 5737; never routed on a real network). That limits one dataset to **762 machines**, above the 100 and 200 agents of the load plan.
- Host names only `sim-linux-NNN` or `sim-windows-NNN`; no e-mail address except `@example.test`; no user paths; no process command lines or environment (the agent does not collect them either).
- The package's own tests run the scan over everything the generators produce and check each output against the **real contract schemas** (A1, A3, A4, A5), so a contract change that the generator does not follow fails a test.
- Run `assertSyntheticOnly(data)` over any dataset a test or the simulator builds by hand before it is sent.

## 4. What is not covered yet

- **History seeding.** Filling 30 days of history for 100 machines (for the 30-day read target, E11-7) needs rows written into the partitioned metric tables. It is built together with E11-7 from the same generators, so it is not duplicated here.
- The local full stack run book was written from the CI files and has not yet been followed on the dedicated machine.
- The tests of the package are written and have not been run locally (project rule); CI runs them.
