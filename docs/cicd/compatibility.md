# Compatibility matrix (E12-5)

The product has one release version (`vX.Y.Z`); the API contract and the agent move at different speeds, so what works with what is written here and checked by the contract check in CI (`pnpm check:contracts` fails a breaking change of the committed contract baseline unless the API version path changes).

| Product version                  | API path  | Agent versions accepted by the API | Queue schema | Database migrations up to |
| -------------------------------- | --------- | ---------------------------------- | ------------ | ------------------------- |
| `0.x` (before the first release) | `/api/v1` | `0.x`                              | 1            | `20261206130000`          |

Rules (`docs/api/versioning-policy.md`): the API keeps accepting previous agent contract versions within a major API version; agents are upgraded by the administrator, never automatically; a server rollback therefore never strands agents. A change of the queue schema is recorded in `docs/packaging/upgrade-and-rollback.md` (a test ties the number there to the code). Add a row at every release.
