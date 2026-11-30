---
name: architecture
description: Use when reviewing or changing system architecture, project structure, component boundaries, or end-to-end data flow.
---

# Architecture skill

1. Read root `CLAUDE.md` and `.claude/OPEN_DECISIONS.md`.
2. Preserve the agreed boundary: agent -> Express API -> Supabase; Next.js -> Express API.
3. Never allow agents or browser code to access Supabase directly.
4. Machine identity is the IP address primary key. Do not add a machine UUID or silently substitute hostname, MAC, OS ID, or agent_id.
5. A changed IP means a new machine record under the current policy; preserve old-IP history. Any alternative requires explicit user approval.
6. Keep agent installation identity distinct from machine identity.
7. Identify impact across agent payloads, API contracts, database foreign keys, dashboard routing, migrations, tests, and historical data.
8. Before implementation, show a concise component diagram and sequence/data flow.
9. Decisions A-K are approved (see OPEN_DECISIONS.md). Do not decide items still listed under "Still deferred" without user approval.
10. Prefer small vertical slices and document architecture decisions.
