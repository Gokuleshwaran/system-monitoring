# Enrollment, credential and IP-claim security design (E6-1, Jira SMD-63, decisions A, C, D, K)

> **Status: proposed, waiting for approval.** Nothing in this document is implemented. No migration is written, no dependency is installed. It follows the format in CLAUDE.md section 13: baseline, open decisions, options, recommendation, approval requested (section 10). When approved, the decisions are copied to `.claude/OPEN_DECISIONS.md` (section Q), CLAUDE.md section 5 and the security-review skill are updated, and E6-2 starts.

## 1. Agreed baseline

- **Identity (decisions A, B, C).** The machine's IPv4 address is the primary key. `agent_id` identifies an installation for authentication, lifecycle and audit only; it is never a machine key. One active agent per IP. A claim on an IP held by another active agent is rejected and audited. An IP change creates a **new** machine record and re-associates the same agent (audited); the old record and its history stay. Loss, reinstall or reimage means: an admin revokes the old agent and issues a new enrollment token. Revoked credentials are rejected immediately.
- **Enrollment (decision D).** Admin-issued, one-time, expiring token. Roles: `admin` and `viewer`, one team.
- **Secrets (CLAUDE.md sections 5 and 8, decision K).** Tokens and credentials are stored only as hashes server-side and shown exactly once; never logged; HTTPS only; the agent never contacts Supabase; the service-role key lives only in `apps/api`; errors reveal no more than the contract allows.
- **Already built or merged**
  - Contract (`docs/api/contracts.md`): A1 enroll, A2 heartbeat, `Authorization: Bearer <credential>` plus `X-Agent-Id`, `401 credential_missing | credential_invalid | credential_revoked`, `401 enrollment_token_invalid`, `409 enrollment_token_used`, `410 enrollment_token_expired`, `409 ip_already_claimed`, `409 agent_ip_mismatch`; admin endpoints M1 to M6 (issue, list, revoke token; list agents; revoke; rotate).
  - Database (`docs/database/data-dictionary.md`): `agents` (`credential_hash`, `credential_rotated_at`, `status`, revocation columns; a revoked agent cannot be reactivated; revoking closes its IP history row), `agent_ip_history` (unique open row per IP and per agent), `enrollment_tokens` (`token_hash` unique, expiry, one use), `audit_log` (append-only; `app.write_audit_event()`; rejects secret-looking keys), RLS (viewers never see hashes).
  - Agent (E5): `CredentialProvider` interface, `SecretString` (prints `[redacted]`), HTTPS client, heartbeat, verified-IP gate, `createReliabilityRuntime`. The credential store and enrollment are what E6-8 and E6-9 add.

## 2. Decisions still open

1. What limits a rogue or compromised **authenticated** agent from claiming a free IP.
2. How an **IP that is reused** by a different machine is shown.
3. The **credential and token design** (format, hashing, comparison, expiry).
4. **Host credential storage** on Windows, Linux and Docker, and how the enrollment token reaches the agent.
5. The **rotation protocol**. This section contains a finding (section 6): the proposal in the epic cannot work with "hash only" storage.
6. **Revocation propagation**.
7. Rate-limit defaults and audit volume (proposed here, tuned in E6-10 and E6-12).

## 3. Threat model

Assets: the ability to register a machine, the ability to write monitoring data for an IP, the credentials, and the audit trail.

| #   | Threat                                                                                                                                             | What the attacker has                                         | Impact                                                                                     | Mitigation (section)                                                                                                                                                                                                    | Residual risk                                                                                                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | **Enrollment token theft**                                                                                                                         | A token seen in chat, an email, shell history or a screenshot | Registers a rogue agent for a free IP                                                      | One use, expiry 24 h by default, bound to a network range (4.1), shown once, hash only, revocable (M3), every use audited                                                                                               | The thief enrolls first inside the range and the window. The admin sees an unexpected `agent.enrolled` and revokes                                                                                  |
| T2  | **Credential theft from a host**                                                                                                                   | Read access to the agent's credential file or a backup        | Sends data as that agent until revoked                                                     | Owner-only file or DPAPI (4.4), never in config, environment, logs or queue, bound range (4.1), rotation and revocation (4.5, 4.6), audit                                                                               | An attacker with the service account or administrator rights on the host can read it: nothing on the host can prevent that                                                                          |
| T3  | **Rogue authenticated agent claims an IP** (squatting: a free IP is taken before its real machine enrolls; or flooding: many fake machine records) | A valid credential (T2) or a valid token (T1)                 | Blocks the real machine (`ip_already_claimed`), clutters the dashboard, grows the database | Network range binding, rate limit on IP changes, audit, revoke frees the IP (4.1)                                                                                                                                       | Inside its own range the agent can still pick any free IP; at most 5 changes a day                                                                                                                  |
| T4  | **Replay of a captured request**                                                                                                                   | A request captured on the wire                                | Re-sends or reuses a credential                                                            | HTTPS with certificate validation always on (E5-4); batches are idempotent by `batch_id` (a replayed batch changes nothing); the bearer credential is not signed per request                                            | A credential captured **after** TLS is gone: revoke or rotate. Per-request signing (HMAC) is a possible later hardening, not release 1                                                              |
| T5  | **Enumeration** of agents, tokens or IPs                                                                                                           | The public API                                                | Learns which `agent_id`s, tokens or IPs exist                                              | Random 122-bit `agent_id`s; same `401` body for a missing, unknown or wrong credential; constant work for unknown ids (4.3); `credential_revoked` is only answered to a **correct** credential of a revoked agent (4.6) | Token errors are distinct (`invalid`, `used`, `expired`) by contract; the token is 256-bit random, so this reveals nothing guessable. `ip_already_claimed` tells a token holder that an IP is taken |
| T6  | **Brute force** of tokens or credentials                                                                                                           | The public API                                                | Guesses a secret                                                                           | 256-bit secrets (not guessable); rate limits and failure throttling (section 7); audit of repeated failures                                                                                                             | Denial of service by flooding: rate limits bound it                                                                                                                                                 |
| T7  | **IP reuse**                                                                                                                                       | A different machine later gets an IP used before              | Old and new machine's data are mistaken for one machine                                    | Association history, dashboard notice, no merge or split (4.2)                                                                                                                                                          | Charts of that IP span two machines until the admin reads the notice. A composite key would need a new approval                                                                                     |
| T8  | **Man in the middle**                                                                                                                              | A position on the network                                     | Reads or alters traffic                                                                    | TLS 1.2 minimum, validation always on, no skip option (E5-4); HSTS and HTTPS-only server (E6-11)                                                                                                                        | A rogue CA that the host trusts                                                                                                                                                                     |
| T9  | **Database leak**                                                                                                                                  | A copy of the tables                                          | Learns hashes                                                                              | Only SHA-256 hashes of 256-bit secrets: a hash cannot be used as a credential (the agent presents the secret, not the hash)                                                                                             | None for credentials; tokens already used are dead                                                                                                                                                  |
| T10 | **Log and bundle leakage**                                                                                                                         | Logs, error reports, the web bundle                           | Reads a secret                                                                             | `SecretString`, redaction patterns, a secret scan in CI and in tests (E6-11, E6-13), the audit table refuses secret-looking keys                                                                                        | A secret pasted into a free-text label: labels are limited to 100 characters and never logged                                                                                                       |
| T11 | **Admin session theft**                                                                                                                            | A dashboard admin session                                     | Issues tokens, revokes, rotates                                                            | Out of scope for E6 (dashboard auth is E7-4); every action is audited with the actor                                                                                                                                    | Depends on Supabase Auth settings                                                                                                                                                                   |

## 4. The open decisions

### 4.1 Question 1: a rogue authenticated agent claiming a free IP (T3)

What exists: any authenticated agent can send a heartbeat with another `reported_ip`; the API then creates a machine record for it (contract 2.11). Nothing limits where, or how often.

| Option                                                                                                                                                 | For                                                                                                                                               | Against                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A. Accept the risk: rate limit IP changes and audit                                                                                                    | No setup for the admin                                                                                                                            | Squatting inside the whole address space is possible; the damage (a real machine cannot enroll) is real |
| **B. Bind each token, and therefore each agent, to an allowed IPv4 range (CIDR); an IP outside it is refused and audited; plus a limit on IP changes** | The admin states where the machine may live (a /32 for a server, a /24 for a DHCP pool); a rogue agent can only act inside it; cheap to implement | One more field to fill in; a machine that moves to another subnet needs a new token                     |
| C. Require the API to see the connection coming from the claimed IP                                                                                    | Strongest proof of the address                                                                                                                    | Fails behind NAT, a proxy or Docker bridge networking; the API sees the proxy, not the agent            |

**Recommendation: B.**

- The token carries a **required** `bound_cidr` (IPv4 CIDR, prefix length 8 to 32, canonical form). The admin types it; there is no hidden "any" default. A wide range such as `10.0.0.0/8` is an explicit, audited choice.
- The agent inherits the range from its token (`agents.bound_cidr`). Enrollment, heartbeat re-association and every IP claim must fall inside it, else `403 ip_not_allowed` (new error code, not retryable) and an audit event. The agent treats it like `ip_already_claimed`: it pauses, keeps its data and keeps probing slowly, so fixing the range by re-enrolling recovers it.
- A limit on **IP changes: 5 per agent per rolling 24 hours** (counted from `agent_ip_history`, no new column). Beyond that: `429 rate_limited` with `Retry-After`, audited. Normal DHCP movement never gets near it.
- Revoking the agent frees its IP at once (already enforced by the database).
- New machine records created by a heartbeat copy `os_family` from the agent's previous machine record (`machines.os_family` is `NOT NULL`, and the heartbeat does not carry it). This is a build note for E6-5.

API and database impact:

- `enrollment_tokens.bound_cidr cidr not null` and `agents.bound_cidr cidr not null` (a migration; existing rows do not exist yet, nothing is live).
- M1 gains the required body field `bound_cidr`; M2 and M4 show it. A1 enroll can answer `403 ip_not_allowed`; so can A2 to A5.
- New error code `ip_not_allowed` (403, not retryable). The agent's classification (E5) adds it to the paused reasons (E6-5 and E6-9).

### 4.2 Question 2: IP reuse (T7)

A different machine can later receive an IP that an earlier machine used. Release 1 has one key, the IP, so the system cannot tell the machines apart by itself; it must tell the **admin**.

**Recommendation (as proposed in the epic):** keep the association history (it exists: `agent_ip_history`) and show it; never merge or split data.

- The machine detail model gains `associations`: the list of `{ agent_id (as an opaque id), assigned_at, ended_at, reason }` for that IP, newest first. The dashboard shows a notice when there is more than one association: "Different agents have reported this IP. Data before <date> belongs to an earlier agent." Charts get a marker at each boundary (frontend, E8).
- `reason`: enrolling an agent on an IP that already has a machine record is `reinstall`; on a brand-new IP it is `enrollment`; a heartbeat re-association is `ip_change`.
- Not done, and needing a new approval if wanted: any merge, split or composite key.

API and database impact: no schema change. One additive field in the dashboard machine-detail model (contract D-endpoints, E7).

### 4.3 Question 3: credential and token design (T5, T6, T9)

**Recommendation**

- **Secrets:** 32 random bytes from `crypto.randomBytes`, URL-safe Base64 (43 characters), with a prefix so that scanners and log redaction can recognize them: enrollment token `smdt_<43>`, agent credential `smdc_<43>`. Opaque: nothing is encoded in them.
- **Storage:** `SHA-256` of the secret as lowercase hex. A slow hash (bcrypt, Argon2) is not needed and would cost CPU on every request: a 256-bit random secret cannot be brute-forced, which is what a slow hash protects against.
- **Lookup:** a token by its hash (unique index, nothing else identifies it); a credential by `agent_id` from `X-Agent-Id` (UUID) and then a **constant-time comparison** (`crypto.timingSafeEqual` on the two 32-byte digests). When the `agent_id` is unknown or the value is malformed the server still hashes the presented secret and compares it with a fixed dummy digest, so response time does not reveal whether an `agent_id` exists. Malformed input (wrong prefix or length) fails before any database access with the same `credential_invalid`.
- **Responses:** `401 credential_missing` (no header), `401 credential_invalid` (anything wrong, unknown agent included), `401 credential_revoked` only for a correct credential of a revoked agent (see 4.6). The body is fixed text (already in the error catalog); it never echoes any part of the credential.
- **Token expiry:** default 24 hours, administrator-chosen from 1 hour to 168 hours (7 days), matching contract M1. Expiry is judged by the **server** clock only.
- **Redemption is one atomic statement** (E6-3): `UPDATE enrollment_tokens SET used_at = now(), used_by_agent_id = … WHERE token_hash = … AND used_at IS NULL AND expires_at > now() RETURNING …`, in the same transaction that creates the agent, the machine record, the history row and the audit event. Two concurrent redemptions: exactly one wins.

API and database impact: none beyond 4.1 and 4.5 (the columns exist). The two prefixes are added to the redaction patterns of the agent logger and the API logger, and to the CI secret scan (E6-11).

### 4.4 Question 4: host credential storage (T2) and how the token reaches the agent

| Platform                 | Options                                                                                                                                                                         | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux**                | (a) file `0600` owned by the service user in a `0700` directory; (b) systemd `LoadCredential` (the agent reads `$CREDENTIALS_DIRECTORY`); (c) environment variable              | **(a), and (b) is read when present.** Never an environment variable (visible in `/proc/<pid>/environ` and in dumps). The agent refuses to start with a credential file that group or others can read, with a message that names the file but never its content                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Docker (Linux hosts)** | Docker secret mounted at `/run/secrets/…`                                                                                                                                       | Read-only secret file, the same reader as Linux through a configurable path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Windows**              | (a) restricted-ACL file only; (b) DPAPI, **CurrentUser scope of the service account**, plus a restricted-ACL directory; (c) DPAPI machine scope; (d) Windows Credential Manager | **(b).** DPAPI keeps the credential unreadable in backups and copies to another account or machine. No native module and no npm dependency: it is the .NET `ProtectedData` class called through PowerShell with a **fixed, encoded script** (a new, separate entry on the command allow-list, not the persistent collector host) that reads the data from **standard input** (never from a command line); one short-lived process, used only to protect (at enrollment) and to unprotect (at start). The directory ACL (owner service account, no inheritance, SYSTEM and Administrators) is set by the installer (E10) with a fixed `icacls` call that this story adds to the command allow-list |

What DPAPI and ACLs do **not** do: stop code running as the service account, SYSTEM or an administrator on that host. Nothing on the host can; the defense is rotation, revocation and the bound range.

Risks of the Windows recommendation, to be weighed: it depends on PowerShell working at start-up. On one developer machine PowerShell misbehaves under security software, and the Windows CI job has been intermittently flaky in the PowerShell collectors. **If DPAPI is unavailable the agent refuses to start with a clear error; it never falls back to a plain file.** Option (a) alone is simpler and independent of PowerShell but leaves the credential in cleartext in backups. Option (c) lets every local process read the credential, so it is rejected.

**The enrollment token is never a command-line value.** A value on the command line lands in shell history and in the process list. The `enroll` command (E6-9) reads the token from: an interactive prompt (no echo), a file (`--token-file`, which the agent refuses if group or others can read it), or standard input (`--token-stdin`). The token is held in memory as a `SecretString`, never written to disk or logs, and forgotten after use.

API and database impact: none. Agent-side: `CredentialStore` implementations for Linux, Docker, Windows (E6-8); allow-list addition for `icacls`.

### 4.5 Question 5: rotation

The epic proposes: the admin triggers rotation, the **next heartbeat response carries a new credential**, the agent confirms, and the old credential works for a grace period (default 10 minutes).

**Finding.** That cannot work with the storage rule "hash only, shown exactly once": to put a new credential into a heartbeat response the server must **hold its plaintext** until the agent picks it up (an encrypted pending slot with a server-side key, or plaintext in the database). That adds a secret at rest and a key to manage, and it is a place for the credential to leak that does not exist today. It also conflicts with contract M6 as merged, which invalidates the old credential **immediately** and returns the new one to the admin once.

| Option                                                                                                                                | For                                                                                                                              | Against                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A. Server generates the new credential and delivers it in the heartbeat (epic proposal)                                               | Matches the ticket                                                                                                               | Needs plaintext (or encrypted plaintext and a key) at rest until delivery; a crash or lost response needs a re-delivery rule |
| **B. The agent generates the new secret itself and sends only its hash; the server never sees the plaintext until the agent uses it** | No secret ever travels from server to agent; nothing extra at rest; safe against a lost response (the hash is simply sent again) | A little more agent logic                                                                                                    |
| C. Keep M6 only: immediate rotation, admin delivers the credential by hand                                                            | Already in the contract                                                                                                          | Every rotation needs hands on the host; no grace period                                                                      |

**Recommendation: B, with C kept as the emergency path.**

Protocol (two-phase, both credentials valid during the grace period):

1. An admin calls the new **M7** `POST /api/v1/machines/{ip}/agent/request-rotation` (audited). The server sets `rotation_requested_at`.
2. The next heartbeat response carries `rotate_credential: true` (additive field).
3. The agent generates a new `smdc_` secret, **stores it locally as "next" first** (atomic write), computes its SHA-256, and calls the new **A6** `POST /api/v1/agent/credential/rotate` authenticated with the current credential, body `{ new_credential_hash }`. The server stores it as `next_credential_hash` with `next_credential_expires_at = now() + 10 minutes` and answers with the grace expiry. Repeating the call with the same hash changes nothing; a different hash replaces the pending one.
4. The agent now uses the new secret. The server accepts the current **or** the pending credential (while unexpired). The **first successful** request with the new one **promotes** it: it becomes `credential_hash`, `credential_rotated_at = now()`, the old credential is rejected from that moment, the pending slot is cleared, and the promotion is audited. The agent then deletes its old secret.
5. If the new credential is never used within the grace period, the pending hash expires, the old credential stays valid, an audit event records it, and the next heartbeat asks again.
6. A crash between steps is safe: the agent keeps "next" on disk; on start it tries the current credential, and on `401 credential_invalid` tries "next" once (the server may already have promoted it).
7. **M6 (immediate rotation by the admin) stays** for a suspected leak, where waiting a grace period is wrong: it kills the old credential at once and returns the new one to the admin (shown once). Revoke and re-enroll is the other emergency path.

API and database impact (additive, nothing is live):

- Migration: `agents.next_credential_hash text`, `agents.next_credential_expires_at timestamptz`, `agents.rotation_requested_at timestamptz` (both next columns set or both null; `next_credential_hash` different from `credential_hash`); hidden from viewers by the existing column grants.
- Contract: A2 response gains optional `rotate_credential`; new A6 and M7; M4 shows `rotation` (`none`, `requested`, `pending`). The agent's response schema is strict, so agents must be updated before the server starts sending the new field; no agent is deployed yet.
- Audit events: `credential.rotation_requested`, `credential.rotation_pending`, `credential.rotated`, `credential.rotation_expired`, and the existing ones.

### 4.6 Question 6: revocation propagation (T2, T5)

| Option                                                            | For                                                                                                      | Against                                                                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **A. No authentication cache: every request reads the agent row** | A revocation or rotation takes effect on the very next request, on any number of API instances; simplest | One indexed read per request                                                      |
| B. In-process cache, at most 5 seconds                            | Fewer reads                                                                                              | Revocation can lag by up to 5 seconds per instance; invalidation code to maintain |
| C. Cache with database notification                               | Immediate and cached                                                                                     | Moving parts that release 1 does not need                                         |

The load is small: 100 agents at default intervals send about 0.5 requests a second each, so about 50 requests a second in total, each needing one primary-key read.

**Recommendation: A for release 1.** **Rule if a cache is ever added: its lifetime never exceeds 5 seconds, and revoke and rotate clear it in the instance that handles them.**

- `credential_revoked` is only returned when the presented credential **matches** the stored hash of a revoked agent. Anyone else, including someone who guessed an `agent_id`, gets `credential_invalid`: a revoked agent's id cannot be told apart from an unknown one without its secret.
- Revoking releases the IP (the database already closes the history row), so a new agent can enroll on it right away. An agent that receives `credential_revoked` stops sending (E5) and shows the re-enrollment-required state (E6-7); the queued data stays within the queue limits.

## 5. Consolidated changes if everything is approved

**Database migration (one, E6-2):** `enrollment_tokens.bound_cidr`; `agents.bound_cidr`, `next_credential_hash`, `next_credential_expires_at`, `rotation_requested_at` with their checks and column grants.

**Contract (additive, with the breaking-change baseline updated in the same story):** M1 `bound_cidr` (required); M2 and M4 show `bound_cidr`; M4 shows `rotation`; new M7 and A6; A2 response `rotate_credential`; machine detail `associations`; new error code `ip_not_allowed` (403).

**Agent:** `CredentialStore` (Linux, Docker, Windows), the `enroll` command, rotation handling, `ip_not_allowed` as a paused reason, `icacls` on the command allow-list.

**Not changing:** the identity policy, the one-time token rule, `agent_id` as authentication identity only, hash-only storage, immediate revocation.

## 6. Rate limits and audit volume (proposed defaults; tuned in E6-10 and E6-12)

A normal agent at default intervals sends about 0.5 requests a second (batches every 5 s, top processes every 5 s, inventory every 30 s, heartbeat every 15 s). While draining a backlog it sends at most 4 a second (the E5 drain limit).

| Limit                                                | Default                                              | Reason                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Per authenticated agent                              | 5 requests a second sustained, burst 40              | Never throttles a draining agent; stops a flood from a stolen credential                                  |
| Enrollment, per source IP                            | 10 a minute and 100 an hour                          | Tokens are 256-bit; this only bounds flooding                                                             |
| Enrollment, per token hash                           | 5 attempts, then the token is refused for 10 minutes | A legitimate token holder retrying                                                                        |
| Authentication failures, per (source IP, `agent_id`) | 10 a minute, then `429` for 30 seconds               | Keyed on the pair, so someone who knows an `agent_id` cannot lock the real agent out from another address |
| Authentication failures, per source IP               | 30 a minute                                          | Bounds scanning                                                                                           |
| IP changes                                           | 5 per agent per 24 hours                             | Section 4.1                                                                                               |

Audit volume: security **state changes** (token issued or revoked, enrollment, IP conflict, IP change, rotation steps, revocation, role denials) are written **in the same transaction** as the change, so there is never an unaudited change and an audit failure aborts it (fail closed). **Failures at high volume** (bad credentials, rate-limit hits) are aggregated: the first event and then at most one per minute per (source, kind) with a count, so an attacker cannot fill the audit table.

## 7. Details chosen without an explicit recommendation (please confirm)

1. `bound_cidr` is **required** (no "any"); prefix length 8 to 32; IPv4 only.
2. A re-enrollment on an IP that already has a machine record uses history reason `reinstall`.
3. `ip_not_allowed` is non-retryable; the agent pauses and keeps probing with the normal backoff.
4. The Windows credential is protected with DPAPI CurrentUser through a one-shot PowerShell process; if that is unavailable the agent refuses to start (no plain-file fallback).
5. The enrollment token is read from a prompt, a file or standard input; **never** a command-line value.
6. The agent tries "next" once after a `credential_invalid` while a rotation is pending (section 4.5, step 6).
7. Labels (100 characters) are free text for the admin: never logged and never in audit `details`.
8. Token and credential prefixes `smdt_` and `smdc_`.

## 8. How the stories change

| Story               | Change                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| E6-2 (SMD-64)       | Adds `bound_cidr`, the migration of section 5, M1 to M3 and M7                                                  |
| E6-3 (SMD-65)       | Checks the reported IP against `bound_cidr`; one atomic statement                                               |
| E6-4 (SMD-66)       | Constant work for unknown ids; `credential_revoked` only to a correct credential; no cache                      |
| E6-5 (SMD-67)       | CIDR check, 5 changes a day, `os_family` copied from the previous record                                        |
| E6-6 (SMD-68)       | Becomes the agent-generated two-phase rotation of 4.5 (M7, A6, heartbeat field); M6 stays as the emergency path |
| E6-7 (SMD-69)       | As written; no cache                                                                                            |
| E6-8 (SMD-70)       | Linux, Docker and Windows stores of 4.4                                                                         |
| E6-9 (SMD-71)       | Token from prompt, file or standard input only                                                                  |
| E6-10, E6-12, E6-13 | Defaults and audit volume of section 6; tests for every row of the threat model                                 |
| E6-11 (SMD-73)      | Adds the `smdt_` and `smdc_` patterns to redaction and the CI secret scan                                       |

Held for E7-1, not decided here: what the API does with queued batches taken under an older IP (the E5 design proposes a `collected_ip` field).

## 9. Not covered, on purpose

Per-request signing, mutual TLS, hardware-backed keys, multi-organization identity (a composite site and IP key needs a new approval), and dashboard-user authentication (E7-4).

## 10. Approval requested

Please answer, or say "go with all recommendations":

1. **Question 1:** option B: a required `bound_cidr` per token and agent, `403 ip_not_allowed` outside it, at most 5 IP changes a day, audited.
2. **Question 2:** association history shown with a notice and chart markers; no merge or split.
3. **Question 3:** `smdt_` and `smdc_` secrets of 256 bits, SHA-256 hash, constant-time comparison with constant work for unknown ids, token expiry 24 hours (1 to 168).
4. **Question 4:** Linux `0600` file or systemd credentials, Docker secret, Windows DPAPI (CurrentUser) through a one-shot PowerShell process and a restricted directory ACL; the token never as a command-line value.
5. **Question 5:** agent-generated two-phase rotation with a 10-minute grace period (new M7 and A6, heartbeat field, three `agents` columns); M6 stays as the immediate emergency path. This replaces the epic's "server delivers the credential in the heartbeat".
6. **Question 6:** no authentication cache in release 1; the 5-second ceiling stays as the rule.
7. The rate-limit and audit-volume defaults of section 6.
8. The details of section 7, in particular items 1 and 4.

After approval: I record the decisions in `.claude/OPEN_DECISIONS.md` (section Q), update CLAUDE.md section 5 and the security-review skill, and move to E6-2.
