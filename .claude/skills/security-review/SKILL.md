---
name: security-review
description: Use when reviewing authentication, agent enrollment, secrets, permissions, data privacy, Docker privileges, or deployment security.
---

# Security review skill

Review the system as a monitoring product that runs on machines and handles operational telemetry.

## Required boundaries

- Only monitor machines with explicit administrative authorization.
- Agent -> Express over HTTPS; dashboard -> Express.
- No agent or browser access to Supabase service-role credentials.
- Authenticate each agent installation separately from dashboard users.
- Agent ID is not machine identity; machine identity is IP primary key.
- Validate that an authenticated agent is permitted to register/report the claimed IP. IP text alone proves no ownership.
- Enrollment tokens are admin-issued, one-time and expiring (approved). One active agent per IP; revoked credentials are rejected immediately.
- Store credential verifier/hash server-side and protect host secrets.
- Support credential revocation and rotation.
- Enrollment tokens carry a required network range (`bound_cidr`); an IP claim outside the agent's range is refused and audited; IP changes are rate limited (approved 2026-12-05).
- Secrets are 256-bit random (`smdt_` token, `smdc_` credential), stored as SHA-256, compared in constant time with the same work for unknown ids. `credential_revoked` is only returned to a correct credential. No plaintext credential is ever held by the server: rotation is agent-generated and two-phase with a grace period.
- Host storage: Linux 0600 or systemd credentials, Docker secret, Windows DPAPI (service account); refuse a readable credential file; never a command-line token value; fail closed, never fall back to a plain file.
- Apply user/team/organization authorization to machine records and metrics.
- Private IP overlap is a known identity collision risk; release 1 is single-organization with a global IP key and treats overlapping ranges as unsupported.
- Minimize process data. Do not collect command lines, environment variables, or user content by default.
- Keep first release read-only. No remote shell, process kill, file deletion, or automatic remediation.

## Docker and host access

- Prefer non-root execution.
- Use read-only mounts and minimum required namespaces/devices.
- Avoid privileged containers and broad host filesystem mounts.
- Explain every elevated permission.
- Clearly distinguish host monitoring from container monitoring.

## Review output

Report findings by severity, affected component, exploit/impact, and concrete mitigation. Do not claim a system is secure solely because it uses HTTPS or Supabase RLS.
