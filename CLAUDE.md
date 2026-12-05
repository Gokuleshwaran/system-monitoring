# System Monitoring Dashboard — Claude Code Project Instructions

## 1. Project purpose

Build a centralized system-monitoring platform for authorized physical computers and virtual machines. Users register monitored endpoints and view their CPU, memory, GPU (where supported), disk, network, process, historical, alert, and recommendation data through a web dashboard.

This repository is intended to be a TypeScript monorepo. The architecture and decisions below are the current baseline, not permission to silently decide unresolved product or infrastructure questions.

## 2. Technology direction

- Frontend: Next.js with React and TypeScript.
- Backend: Node.js, Express, TypeScript.
- Database/platform: Supabase PostgreSQL.
- Agent: TypeScript/Node.js, with Windows and Linux platform-specific collectors.
- Agent deployment: native installation and Docker-based installation, subject to platform limitations.
- Local agent buffering: SQLite.
- Packaging/orchestration: Docker and Docker Compose where appropriate.
- Source control and CI: GitHub, pull requests, automated checks.
- Workspace: pnpm workspaces in a monorepo (layout approved as in section 11). Node 22 LTS, Zod, Vitest, Playwright, ESLint + Prettier, Husky.

Do not create a separate React application alongside Next.js unless the user explicitly changes the architecture. Next.js is the React application framework.

## 3. System architecture

The intended data path is:

1. A monitoring agent runs on each authorized Windows/Linux physical machine or VM.
2. The agent collects host metrics using platform-appropriate interfaces.
3. The agent normalizes and validates samples, batches them, and buffers unsent data in a local SQLite queue.
4. The agent sends authenticated outbound HTTPS requests to the Express API.
5. Express authenticates the agent, validates payloads, applies authorization and idempotency rules, and writes to Supabase PostgreSQL.
6. The Next.js dashboard calls the Express API to display machine lists, latest metrics, historical metrics, processes, alerts, and recommendations.
7. The backend analysis layer initially uses transparent rule-based logic. AI-assisted explanations may be considered later.

The agent must not connect directly to Supabase. The browser/dashboard must not connect directly to agents. Do not expose Supabase service-role credentials to the browser or agent.

## 4. Machine identity — explicit finalized decision

**The machine's IP address is the primary key and machine identity. Do not create or introduce a separate `machine_id` UUID.**

- Use PostgreSQL `INET` for the canonical IP value where supported.
- `machines.ip_address` is the primary key.
- Machine-scoped tables reference `machines.ip_address` as a foreign key.
- API and dashboard machine selection use the IP address.
- IP address is not merely a display attribute in this design; it is the selected identity key.
- If an agent reports a new IP that is not already registered, the current policy is to create a new machine record. The previous IP record and its historical data remain associated with the old IP; do not silently migrate or merge historical data.
- Do not silently update an existing machine's primary key when an IP changes.
- Do not infer that hostname, MAC address, OS machine GUID, serial number, or agent ID is a replacement machine key. These may be useful metadata or authentication/audit attributes only if approved.

### Approved identity policy (2026-11-30; details in `.claude/OPEN_DECISIONS.md`)

- Release 1 is a single organization with a global IP-only key. A second agent claiming an IP held by an active agent is rejected and audited. Overlapping private ranges are unsupported.
- The agent reports one primary IPv4 from the default-route interface (admin-overridable). IPv6 is deferred; routes still canonicalize and URL-encode IPs.
- One active agent per IP. On an IP change, a new machine record is created and the agent is re-associated (audited); the old record is kept, marked offline/stale.

### Identity risks that must remain visible

IP-only identity has known limitations:
- Private IP addresses can repeat across separate networks or organizations (unsupported in release 1).
- DHCP, VPNs, network changes, and interface selection can change the reported address.
- A different device may later receive an IP previously used by another device.
- IPv6 has canonicalization and URL-encoding considerations.

These limitations are not permission to add a hidden machine UUID. Any change to the identity scope (for example a composite site+IP key) needs a new explicit user approval.

## 5. Agent identity and authentication distinction

A separate `agent_id` may identify an agent installation/credential for authentication, lifecycle management, and audit. It is **not** the machine primary key and must not be used as a substitute machine identity.

Approved lifecycle: registration uses an admin-issued, one-time, expiring enrollment token. One active agent per IP; loss/reinstall means the admin revokes the old agent and issues a new token; rotation is on admin request; revoked credentials are rejected immediately. Do not assume an agent can safely claim any IP merely by sending it. Validate enrollment and authorization server-side.

Store only credential hashes or secure verifier material server-side; protect secrets on the host using appropriate OS facilities or Docker secrets. Never log tokens.

### Approved enrollment and credential policy (2026-12-05; details in `docs/security/enrollment-credentials-design.md` and `.claude/OPEN_DECISIONS.md` section Q)

- Every enrollment token carries a required `bound_cidr`; the agent inherits it. An IP outside it is refused (`403 ip_not_allowed`) and audited. At most 5 IP changes per agent per 24 hours.
- Tokens (`smdt_`) and credentials (`smdc_`) are 256-bit random, stored as SHA-256 only, compared in constant time, shown once. `credential_revoked` is only answered to a correct credential of a revoked agent. There is no authentication cache in release 1 (never more than 5 seconds if one is added).
- Rotation is agent-generated and two-phase with a 10-minute grace period; the server never holds a credential in plaintext. Immediate rotation by the admin (M6) and revoke plus re-enroll are the emergency paths.
- On the host: Linux file mode 0600 or systemd credentials, Docker secret, Windows DPAPI for the service account. The agent refuses to start rather than fall back to a readable file. The enrollment token is never a command-line value.
- Different agents reporting the same IP over time are shown to the admin as an association history; there is no merge or split.

## 6. Current functional scope

- Monitor physical machines and VMs.
- Support Windows and Linux.
- Support native agent installation and a Docker deployment path.
- Collect CPU, RAM, GPU where supported, disk, network, system details, and processes.
- Support both top CPU/RAM processes and a full process inventory.
- GPU: NVIDIA only in release 1 (others report unsupported). Alerts: acknowledge-only, in-app. Roles: admin and viewer in a single team; no multi-tenancy.
- Default intervals (approved; configurable server-side via heartbeat with floor/ceiling limits):
  - CPU/RAM sampling: every 2 seconds.
  - GPU and slower metrics: every 5 seconds.
  - Metric batch transmission: every 5 seconds.
  - Heartbeat: every 15 seconds.
  - Top processes: every 5 seconds.
  - Full process inventory: every 30 seconds.
  - Per-device detail (disks, network interfaces, GPUs): every 30 seconds (approved 2026-12-01; scalar totals stay at 5 seconds).
- Detailed metrics retention target: 30 days. Top-process history is stored at 5-second resolution for 24 hours, then one snapshot per minute until 30 days (approved 2026-12-01; details in `.claude/OPEN_DECISIONS.md`, section L).
- Agent buffers offline data in SQLite and retries with bounded exponential backoff.
- Rule-based alerts/recommendations first; AI later.
- First release is read-only. Never kill processes, delete files, change host settings, or execute remediation automatically.

These are approved defaults/scope; exact wire contracts and database schemas are still produced and reviewed in the contracts and database stories.

## 7. Reliability and data correctness

- Include stable batch/event identifiers for idempotent ingestion; do not rely on IP alone for duplicate prevention.
- Use UTC timestamps and document whether timestamps represent sample time, batch time, or ingestion time.
- Preserve original sample timestamps when replaying queued data.
- Acknowledge only data successfully accepted/persisted according to the API contract.
- Use bounded local queue storage, retry/backoff, and a documented overflow policy.
- Validate metric ranges and distinguish unsupported/unavailable metrics from zero.
- Handle partial collector failures without fabricating values.
- Consider clock skew and out-of-order batches.
- Define process snapshot frequency and retention to avoid uncontrolled data growth.

## 8. Security and privacy

- Monitor only machines the user is authorized to administer.
- Agent-to-backend communication must use HTTPS and authenticated agent credentials.
- Dashboard users authenticate through Supabase Auth or the approved auth integration; backend enforces ownership/roles.
- Apply least privilege to Docker mounts, host namespaces, service accounts, and file permissions.
- Do not collect process command-line arguments, environment variables, user content, or secrets by default.
- Do not run shell commands from metric payloads.
- Do not add remote process-control or arbitrary command execution features.
- Keep credentials and secrets out of source control, logs, frontend bundles, and agent payloads.
- Apply database constraints, indexes, retention, and access policies deliberately.

## 9. Frontend direction

Proposed pages:
- Overview / machine inventory.
- Machine detail and live/latest resource view.
- Historical metric charts.
- Process explorer (top processes and full list).
- Alerts.
- Recommendations.
- Machine and agent settings.

The selected machine is identified by IP address. All machine-specific API requests must use the selected IP consistently. Do not use a hidden machine UUID.

Approved: poll roughly every 5 seconds for latest metrics (paused when the tab is hidden), with bounded time windows (15m, 1h, 6h, 24h, 7d, 30d) and server-side downsampling for historical queries. WebSockets/SSE/Realtime are not part of release 1; do not introduce them without a new approval.

## 10. Backend direction

Expected modules:
- Dashboard user authentication and authorization.
- Machine registry.
- Agent enrollment and credential lifecycle.
- Heartbeat and agent configuration.
- Metric/process ingestion.
- Latest and historical metric queries.
- Alert and recommendation services.
- Rule-based analysis.
- Retention/aggregation jobs.

API conventions are approved: `/api/v1`, `/api/v1/machines/{ip}/...`, `/api/v1/agent/*`, RFC 9457 problem+json errors with request IDs, cursor pagination. Detailed request/response schemas are defined in `packages/api-contracts` through the contracts stories.

Approved backend design (2026-12-05; `docs/api/backend-design.md`, `.claude/OPEN_DECISIONS.md` section R): the API reaches the database through a direct pooler connection with a least-privilege `smd_api` role (writes only through SQL functions) and holds no service-role key; dashboard users are verified from their Supabase token and their role is loaded on every request, deny by default; a queued batch under an older IP is accepted under its collection-time IP only if `agent_ip_history` shows the agent held it.

## 11. Monorepo direction

Approved layout:

```text
apps/
  web/                 # Next.js dashboard
  api/                 # Express API
  agent/               # TypeScript monitoring agent
packages/
  shared-types/
  validation/
  api-contracts/
supabase/
  migrations/
  seed.sql
infrastructure/
  docker/
  scripts/
.github/
  workflows/
.claude/
  skills/
  OPEN_DECISIONS.md
CLAUDE.md
package.json
pnpm-workspace.yaml
tsconfig.base.json
```

## 12. Engineering workflow

- Work in small, reviewable increments.
- Before implementation, inspect the repository and report its current state.
- Read relevant skill instructions before changing a subsystem.
- For cross-cutting changes, explain affected components, schema, APIs, migration needs, tests, and backwards compatibility.
- Prefer explicit types, runtime validation, structured logging, and testable modules.
- Add migrations for schema changes; do not edit production schema manually.
- Never fabricate successful test/build results. Run checks and report exact outcomes.
- Do not overwrite user changes or delete files without explicit approval.
- Ask before installing dependencies, running destructive commands, deploying, or changing cloud resources.
- Keep documentation and `.claude/OPEN_DECISIONS.md` updated when a decision is made.

## 13. Required response format for unresolved design work

When asked to design or implement an unresolved area:
1. State the current agreed baseline.
2. List the decision(s) still open.
3. Present viable options with trade-offs.
4. Recommend an option and explain why.
5. Ask the user to approve the decision before locking it into code or migrations.

Do not silently resolve anything listed in `.claude/OPEN_DECISIONS.md`.

## 14. Skills

Use the matching skill under `.claude/skills/` for architecture, agent, backend, database, frontend, security, and testing/DevOps work. Skills provide task-specific procedures; this root file remains the source of project-wide constraints.
