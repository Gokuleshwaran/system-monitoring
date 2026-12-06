# Decision index (E12-13)

Every approved decision, in order, with where its detail lives. The authoritative text is `.claude/OPEN_DECISIONS.md` (sections A to Y); a design page next to the code carries the reasoning. A decision changes only with a new explicit approval; a change updates this index, `OPEN_DECISIONS.md` and the design page in the same pull request.

| Section | Decision (as titled)                                                                                                                          |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A       | IP identity scope                                                                                                                             |
| B       | Reported IP                                                                                                                                   |
| C       | Agent lifecycle                                                                                                                               |
| D       | Registration and ownership                                                                                                                    |
| E       | Database design                                                                                                                               |
| F       | API contracts                                                                                                                                 |
| G       | Agent behavior                                                                                                                                |
| H       | Docker                                                                                                                                        |
| I       | Dashboard behavior                                                                                                                            |
| J       | Analysis and recommendations (defaults, tunable)                                                                                              |
| K       | Hosting and delivery                                                                                                                          |
| L       | Database design details (approved 2026-12-01)                                                                                                 |
| M       | Epic E2 delivery decisions (approved 2026-12-03, "approve with changes")                                                                      |
| N       | API contract decisions (approved 2026-12-03, "go with all recommendations")                                                                   |
| O       | Agent collector approach (approved 2026-12-04, Option 1; details in `docs/agent/collector-approach.md`)                                       |
| P       | Agent queue and transport (approved 2026-12-04, all recommendations; details in `docs/agent/queue-transport-design.md`)                       |
| Q       | Enrollment, credentials and IP claims (approved 2026-12-05, all recommendations; details in `docs/security/enrollment-credentials-design.md`) |
| R       | Backend design (approved 2026-12-05, all recommendations; details in `docs/api/backend-design.md`)                                            |
| S       | Machine registry API (approved 2026-12-05, "A, B and C as recommended"; story SMD-81)                                                         |
| T       | Agent queue directory (approved 2026-12-06; story SMD-174)                                                                                    |
| U       | Frontend (approved 2026-12-06, all recommendations; story SMD-92; details in `docs/frontend/design.md`)                                       |
| V       | Analytics, alerts and recommendations (approved 2026-12-06, all recommendations; story SMD-113; details in `docs/analytics/design.md`)        |
| W       | Packaging and deployment (approved 2026-12-06, all recommendations; story SMD-127; details in `docs/packaging/design.md`)                     |
| X       | Testing and quality (approved 2026-12-06, all recommendations; story SMD-141; details in `docs/testing/strategy.md`)                          |
| Y       | CI/CD, release, operations and documentation (decided 2026-12-06 on the owner's delegation)                                                   |

## Design pages by area

| Area                                 | Page                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Database                             | `docs/database/data-dictionary.md`, `erd.md`, `migrations.md`                                    |
| API contracts and versioning         | `docs/api/contracts.md`, `versioning-policy.md`, `backend-design.md`                             |
| Agent collectors, queue, credentials | `docs/agent/collector-approach.md`, `queue-transport-design.md`, `credentials-and-enrollment.md` |
| Enrollment and credentials           | `docs/security/enrollment-credentials-design.md`                                                 |
| Frontend                             | `docs/frontend/design.md`                                                                        |
| Analytics, alerts, recommendations   | `docs/analytics/design.md`                                                                       |
| Packaging and deployment             | `docs/packaging/design.md` and the pages beside it                                               |
| Testing and quality                  | `docs/testing/strategy.md`                                                                       |
| CI/CD, release, operations           | `docs/cicd/design.md`                                                                            |
