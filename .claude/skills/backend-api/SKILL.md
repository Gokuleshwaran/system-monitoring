---
name: backend-api
description: Use when implementing Express APIs, agent ingestion, authentication, machine management, queries, alerts, or recommendations.
---

# Backend API skill

## Architecture

- Express + Node.js + TypeScript.
- Backend is the trusted boundary between agents, dashboard users, and Supabase.
- Agents send outbound HTTPS requests to backend.
- Dashboard calls backend APIs.
- No direct agent/browser access to Supabase service-role credentials.

## Machine identity

- IP address is the machine primary key.
- Do not create or use a separate machine_id.
- Machine-scoped route parameters and records identify machines by IP.
- New IP -> new machine record under current approved policy; do not migrate old metrics or silently mutate primary keys.
- `agent_id` is an agent installation/authentication identity, not machine identity.
- Approved: global IP-only key, single organization; a claim on an IP held by another active agent is rejected and audited. One active agent per IP. Roles: admin and viewer.

## API responsibilities

Expected capabilities:
- Agent enrollment/authentication and credential lifecycle.
- Heartbeat and configuration retrieval.
- Metric batch ingestion.
- Process snapshot ingestion.
- Machine inventory and details.
- Latest and historical metric queries.
- Process queries.
- Alerts and recommendations.

Approved conventions: `/api/v1`; `/api/v1/machines/{ip}/...` (canonicalized, URL-encoded IP); `/api/v1/agent/*`; RFC 9457 problem+json errors with request IDs; cursor pagination. Detailed schemas live in `packages/api-contracts`.

## Implementation requirements

- Validate every request at runtime (e.g. shared schema package).
- Authenticate agents independently from dashboard users.
- Authorize dashboard users against machine ownership/team scope.
- Use idempotency keys/batch IDs and database constraints for ingestion.
- Validate timestamps, numeric ranges, payload sizes, and supported metric shapes.
- Return explicit acknowledgements and errors so the agent queue can safely retry.
- Normalize and validate IP input consistently; account for IPv6 path encoding.
- Use parameterized queries / safe Supabase client calls.
- Add rate limits, structured logs, request IDs, and safe error handling.
- Never log credentials or sensitive process details.
- Do not allow arbitrary remote commands.

## Before coding

Read OPEN_DECISIONS.md and `docs/api/contracts.md` (the endpoint list, payload fields and conventions; implement exactly what it says and change it first if it must change). The auth model (Supabase Auth, admin/viewer roles), enrollment flow (one-time token), tenant scope (single team) and API conventions are approved; get review of the detailed payload schemas before implementing.
