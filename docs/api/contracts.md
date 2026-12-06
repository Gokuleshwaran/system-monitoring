# API contracts: design document

> **Implementation status:** D1 to D12 (E7-5, E7-9 to E7-12; S5 is not served yet), A2 to A5 and S1 to S4 (E7-6 to E7-8), M1 to M8, A1 and A6 are served by `apps/api` (E6-2 to E6-7, E6-12); all contracts of release 1 are implemented as schemas in `packages/api-contracts` (H1, A1 to A6, D1 to D13, S1 to S5, M1 to M8; E3-2 to E3-11, E6-6, E6-12), with mock data for the web app and shared valid/invalid fixtures (`@smd/api-contracts/fixtures`) replayed by the API and agent tests. CI runs `pnpm check:contracts`, which compares every contract's request and response fields with `packages/api-contracts/contract-baseline.json` and fails on a breaking change unless the version path is bumped (`pnpm contracts:update` records an intended change).
>
> **Status: design for review (Jira SMD-23, story E3-1, epic SMD-22).** The product owner approved the recommendations in this document on 2026-12-03 ("go with all recommendations"); the document as a whole counts as approved when its pull request is merged. No route is added to `apps/api` by the contract stories. Section 11 lists the details I chose without an explicit recommendation, so they can be confirmed or changed in review.

Sources: `CLAUDE.md`, `.claude/OPEN_DECISIONS.md` (decisions B, C, D, E, F, G, I, J, L, M), [the data dictionary](../database/data-dictionary.md) and the implemented migrations in `supabase/migrations/`.

## 1. Rules for every contract

| #   | Rule                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | A machine is identified only by its IP address. No contract contains a field named `machine_id`, and no route uses a UUID for a machine.                                    |
| R2  | `agent_id` identifies an agent installation for authentication, lifecycle management and audit. It is never a machine key and never appears in a metric or process payload. |
| R3  | Contracts carry no command lines, arguments, environment variables, user names, file paths or secrets. Process entries are strict: an unknown field is rejected.            |
| R4  | All timestamps are UTC, RFC 3339, with milliseconds and a `Z` suffix (for example `2026-12-03T10:15:30.123Z`). A timestamp without a UTC offset is rejected.                |
| R5  | An unavailable or unsupported metric is `null`, never `0`. Capability metadata says why (`gpu_status`).                                                                     |
| R6  | The IP an agent reports is a claim. The API authenticates the agent first and decides which machine record the data belongs to.                                             |
| R7  | An acknowledgement is sent only after the data is persisted.                                                                                                                |
| R8  | Every error is `application/problem+json` with a `request_id`. Responses never contain stack traces, SQL, file paths or credentials.                                        |

## 2. Conventions

### 2.1 Paths, versions and content types

- All routes are under `/api/v1`. Agent routes: `/api/v1/agent/*`. Machine-scoped routes: `/api/v1/machines/{ip}/...`. Admin-only collections: `/api/v1/admin/*`.
- Requests with a body use `Content-Type: application/json` (UTF-8); anything else is `415 unsupported_media_type`. Responses are `application/json`, errors `application/problem+json`.
- JSON property names are `snake_case`. Enumerations are lowercase strings. Integers that are byte counts or rates are JSON integers; percentages and temperatures are JSON numbers.
- A new incompatible version would live under `/api/v2` (see section 9).

### 2.2 IP address type and path encoding (story E3-3)

The IP is a single host IPv4 address in canonical dotted-decimal form: four decimal octets, 0 to 255, **no leading zeros** (`192.168.001.010` and `192.168.1` are rejected, so there is exactly one spelling per address).

| Rejected input                                    | Error code (in `errors[].code`) |
| ------------------------------------------------- | ------------------------------- |
| not four dotted decimal octets, or an octet > 255 | `ip_malformed`                  |
| leading zeros or a short form such as `192.168.1` | `ip_ambiguous_spelling`         |
| a prefix or range such as `10.0.0.0/24`           | `ip_range_not_allowed`          |
| `127.0.0.0/8`                                     | `ip_loopback`                   |
| `169.254.0.0/16`                                  | `ip_link_local`                 |
| `0.0.0.0/8`                                       | `ip_unspecified`                |
| `224.0.0.0/4`                                     | `ip_multicast`                  |
| `240.0.0.0/4` and `255.255.255.255`               | `ip_reserved`                   |
| any IPv6 address, as a **reported** machine IP    | `ip_ipv6_not_supported`         |

The database check (`machines_ip_is_usable_host`) rejects the same ranges except `240.0.0.0/4` (other than `255.255.255.255`) and accepts leading zeros as the same key; the contract is deliberately stricter, so ambiguous spellings never reach the database.

Paths: `{ip}` is the canonical string, percent-encoded (`encodeIpForPath`) and decoded with `decodeIpFromPath`. IPv4 needs no encoding. For IPv6 the encoder supports RFC 5952 canonical form with every `:` percent-encoded as `%3A` (for example `2001%3Adb8%3A%3A1`), so the routes are ready for IPv6, but an IPv6 address is rejected wherever a machine IP is reported or used (release 1 is IPv4-only). No other code parses IPs: all three apps use this one utility.

### 2.3 Authentication

| Kind              | Used by              | How                                                                                                                                               |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent credential  | `/api/v1/agent/*`    | `Authorization: Bearer <credential>` plus the header `X-Agent-Id: <agent_id>`. The API looks the agent up by id and verifies the credential hash. |
| Enrollment token  | `enroll` only        | The one-time token is in the request body, not a header. No bearer credential exists yet.                                                         |
| Dashboard session | everything else      | `Authorization: Bearer <Supabase Auth access token>`. The API resolves the user's profile and role (`admin` or `viewer`).                         |
| None              | `GET /api/v1/health` | Returns only `{ "status": "ok" }`.                                                                                                                |

A missing or malformed credential is `401 credential_missing`; an unknown agent or wrong credential is `401 credential_invalid`; a revoked agent is `401 credential_revoked` (non-retryable). The 401 body never says which part was wrong beyond the code, and never echoes a credential.

### 2.4 Request IDs

The API generates a `request_id` for every request and returns it in the `X-Request-Id` response header and in the `request_id` property of every problem document. The same value is logged. A client-supplied value is ignored.

### 2.5 Errors (story E3-4)

Body of every error (RFC 9457):

```json
{
  "type": "urn:smd:problem:validation_failed",
  "title": "Request validation failed",
  "status": 400,
  "detail": "2 fields are invalid.",
  "instance": "/api/v1/agent/metrics",
  "code": "validation_failed",
  "request_id": "5b0f6a1e-3c1c-4a52-9c52-2d3e0a8b7f10",
  "retryable": false,
  "errors": [
    {
      "path": "fast[0].cpu_pct",
      "code": "too_big",
      "message": "Must be at most 100."
    }
  ]
}
```

`retry_after_seconds` is added to 429 and 503. `errors` lists each invalid field path (RFC 6901-style, dotted with indexes) and appears only on validation errors. The catalog:

| Code                                             | Status | Retryable | Meaning                                                                                                                           |
| ------------------------------------------------ | ------ | --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `validation_failed`                              | 400    | no        | Body, query or path failed schema validation; see `errors`.                                                                       |
| `invalid_json`                                   | 400    | no        | The body is not valid JSON.                                                                                                       |
| `empty_batch`                                    | 400    | no        | A metrics batch with no samples.                                                                                                  |
| `batch_too_large`                                | 400    | no        | More than 500 samples (or more than 100 top snapshots, or more than 5000 inventory processes).                                    |
| `sample_in_future`                               | 400    | no        | A sample time later than server time plus 5 minutes.                                                                              |
| `sample_too_old`                                 | 400    | no        | A sample time older than 30 days.                                                                                                 |
| `collected_ip_not_held`                          | 400    | no        | `collected_ip` is an IP the agent did not hold over the sample times (design 4.1). The agent drops and counts the batch.          |
| `top_n_exceeded`                                 | 400    | no        | A top list longer than the machine's configured top-N.                                                                            |
| `time_range_invalid`                             | 400    | no        | `from` is not before `to`, or a range/window parameter is inconsistent.                                                           |
| `window_too_large`                               | 400    | no        | An explicit window longer than 30 days, or starting more than 30 days ago.                                                        |
| `cursor_invalid`                                 | 400    | no        | The cursor was not issued by the server or was altered.                                                                           |
| `cursor_expired`                                 | 400    | no        | The cursor is older than 15 minutes.                                                                                              |
| `ip_malformed` and the other `ip_*` codes of 2.2 | 400    | no        | An invalid IP (path, query or body); the code is the reason in 2.2.                                                               |
| `credential_missing`                             | 401    | no        | No bearer credential or no `X-Agent-Id`.                                                                                          |
| `credential_invalid`                             | 401    | no        | Unknown agent or wrong credential.                                                                                                |
| `credential_revoked`                             | 401    | no        | The agent was revoked; the agent must stop and wait for re-enrollment.                                                            |
| `enrollment_token_invalid`                       | 401    | no        | Unknown or malformed enrollment token.                                                                                            |
| `session_invalid`                                | 401    | no        | Missing, malformed or expired dashboard access token.                                                                             |
| `forbidden`                                      | 403    | no        | The role is not allowed to call this endpoint.                                                                                    |
| `ip_not_allowed`                                 | 403    | no        | The reported IP is outside the network the agent is bound to (E6-1). Audited; the agent pauses and keeps probing.                 |
| `machine_not_found`                              | 404    | no        | No machine record for `{ip}`.                                                                                                     |
| `process_data_not_found`                         | 404    | no        | A registered machine that has no top-process snapshot (D5) or no inventory (D6) yet (E7-11).                                      |
| `alert_not_found`                                | 404    | no        | No alert with that id on that machine.                                                                                            |
| `alert_rule_not_found`                           | 404    | no        | No alert rule with that key (S5, E9-3).                                                                                           |
| `token_not_found`                                | 404    | no        | No enrollment token with that id.                                                                                                 |
| `no_active_agent`                                | 404    | no        | The machine has no active agent (revoke or rotate has nothing to act on).                                                         |
| `enrollment_token_used`                          | 409    | no        | The token was already redeemed.                                                                                                   |
| `ip_already_claimed`                             | 409    | no        | Another active agent holds the reported IP. The claim is rejected and audited.                                                    |
| `agent_ip_mismatch`                              | 409    | yes       | A data request reports an IP the agent is not associated with. Send a heartbeat (which re-associates), then retry the same batch. |
| `alert_already_cleared`                          | 409    | no        | The alert is cleared and cannot be acknowledged.                                                                                  |
| `rotation_not_requested`                         | 409    | no        | The agent tried to register a new credential but no admin asked for a rotation (A6).                                              |
| `https_required`                                 | 426    | no        | Plain HTTP reached the API where HTTPS is required (E6-11). Nothing was processed.                                                |
| `enrollment_token_expired`                       | 410    | no        | The token's expiry time has passed.                                                                                               |
| `payload_too_large`                              | 413    | no        | The body exceeds the size limit (2.9).                                                                                            |
| `unsupported_media_type`                         | 415    | no        | Not `application/json`.                                                                                                           |
| `rate_limited`                                   | 429    | yes       | Too many requests; honour `Retry-After`.                                                                                          |
| `internal_error`                                 | 500    | yes       | Unexpected failure. No detail is exposed.                                                                                         |
| `storage_unavailable`                            | 503    | yes       | The database is unavailable, or the partition for a sample's day is missing; honour `Retry-After`.                                |

### 2.6 Pagination (story E3-5)

List endpoints accept `limit` (integer 1 to 200, default 50) and `cursor`. They return `{ "items": [...], "next_cursor": string | null }`; `next_cursor` is `null` on the last page. A `limit` above 200 is **rejected** (`validation_failed`), not clamped. Cursors are opaque, signed by the server and valid for 15 minutes (`cursor_invalid`, `cursor_expired`). Every list has a fixed default order with a unique tie-breaker, so paging is stable; the allowed `sort` values are listed per endpoint.

### 2.7 Time ranges and chart buckets (story E3-5)

History endpoints take either a preset `range` or an explicit `from` and `to`:

- `range`: one of `15m`, `1h`, `6h`, `24h`, `7d`, `30d`, ending now.
- Explicit window: `from` and `to`, both RFC 3339 UTC, `from` before `to`, window at most 30 days, `from` not older than 30 days.

The API chooses the bucket size; the client never asks for raw samples. For presets:

| Range | Bucket | Points | Served from               |
| ----- | ------ | ------ | ------------------------- |
| 15m   | 5 s    | 180    | raw samples               |
| 1h    | 15 s   | 240    | raw samples               |
| 6h    | 1 min  | 360    | raw samples               |
| 24h   | 5 min  | 288    | raw samples               |
| 7d    | 1 h    | 168    | hourly rollups (see note) |
| 30d   | 2 h    | 360    | hourly rollups (see note) |

For an explicit window the API picks the smallest bucket from `5 s, 15 s, 1 min, 5 min, 1 h, 2 h` that keeps the window at or under 400 points; any window longer than 24 hours uses an hour or more and therefore rollups. A 30-day request never returns raw 2-second samples.

Note (approved 2026-12-03, changes the earlier note that rollups serve only data older than 30 days): ranges of 7 days and longer are served from `metric_rollups_hourly`, because aggregating 30 days of 2-second samples (about 1.3 million rows per machine) at query time is too slow, and the load test that would measure it has not been written. The most recent, incomplete hour is not in the rollup table (the rollup job runs at :05 and covers completed hours), so the API appends that hour computed from raw samples. A 2-hour bucket combines two hourly rows. Rollups only exist from the time the job first ran; earlier hours are simply absent (a gap).

### 2.8 Gaps and unavailable data

- A bucket with no data is **omitted** from a history response (never returned as 0). The client detects a gap when two consecutive `t` values differ by more than `bucket_seconds`.
- In latest-metrics and machine models, each metric group has `available: boolean`. When `false`, every value in the group is `null`. A value can also be `null` while the group is available (that one reading failed).

### 2.9 Limits

| Limit                                        | Value                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request body size                            | 1 MiB (`payload_too_large`), except `processes/inventory`: 2 MiB (see section 11)                                                                       |
| Samples per metrics batch (all three arrays) | 500 in total                                                                                                                                            |
| Top snapshots per request                    | 100; each ranked list at most 50 entries and at most the machine's top-N (default 20)                                                                   |
| Processes per inventory                      | 5000                                                                                                                                                    |
| Strings                                      | process `name` 1 to 255, `device` 1 to 128, `hostname` at most 253, `os_version` 128, `arch` 32, `cpu_model` 256, `agent_version` 64, token `label` 100 |
| Page size                                    | 200 (default 50)                                                                                                                                        |
| Explicit time window                         | 30 days                                                                                                                                                 |
| Clock skew accepted                          | sample time at most 5 minutes after server time; at most 30 days before                                                                                 |

Rate limits are defined in E6-10; the contract only fixes the `429` shape.

### 2.10 Idempotency and acknowledgement

- Every ingestion request has a `batch_id` (UUID generated by the agent) in the body. The ledger row is `ingest_batches.batch_id` (primary key).
- A repeated `batch_id` returns **200** with `already_accepted: true` and the counts of the first acceptance; nothing is written twice. Samples are also protected by the sample tables' own keys (`ON CONFLICT DO NOTHING`), so a partly overlapping retry with a new `batch_id` is also harmless; those rows are counted in `duplicate_samples`.
- The `200` is sent only after the data and the ledger row are committed. Any non-2xx means "not persisted".
- **A batch is accepted whole or rejected whole.** If any sample is invalid the API answers `400 validation_failed` with the failing sample indexes and writes nothing. A `400` is not retryable: the agent drops (and counts) that batch instead of resending it, so one bad sample cannot block its queue forever.
- Out-of-order batches (older sample times than already stored) are accepted.

### 2.11 Which endpoint changes a machine's IP

Only `enroll` and `heartbeat` can create a machine record or re-associate an agent with a new IP (decision C). A data request (`metrics`, `processes/*`) whose `reported_ip` differs from the IP the agent is currently associated with is rejected with `409 agent_ip_mismatch` (retryable): the agent sends a heartbeat, which performs the re-association (new machine record, old record untouched, event audited), then resends the batch with the new IP. If another active agent holds the claimed IP the answer is `409 ip_already_claimed`.

## 3. Endpoint inventory

Roles: `agent` = agent credential, `admin`/`viewer` = dashboard session. "Both" means viewer and admin.

| ID  | Method and path                                            | Auth             | Story | Purpose                                           |
| --- | ---------------------------------------------------------- | ---------------- | ----- | ------------------------------------------------- |
| A1  | `POST /api/v1/agent/enroll`                                | enrollment token | E3-8  | Redeem a token, receive the credential            |
| A2  | `POST /api/v1/agent/heartbeat`                             | agent            | E3-9  | Liveness, capabilities, configuration, IP changes |
| A3  | `POST /api/v1/agent/metrics`                               | agent            | E3-6  | Metric batch                                      |
| A4  | `POST /api/v1/agent/processes/top`                         | agent            | E3-7  | Top-process snapshots                             |
| A5  | `POST /api/v1/agent/processes/inventory`                   | agent            | E3-7  | Full process inventory                            |
| A6  | `POST /api/v1/agent/credential/rotate`                     | agent            | E6-6  | Register the hash of a new credential (rotation)  |
| D1  | `GET /api/v1/machines`                                     | both             | E3-10 | Machine inventory                                 |
| D2  | `GET /api/v1/machines/{ip}`                                | both             | E3-10 | Machine detail and capabilities                   |
| D3  | `GET /api/v1/machines/{ip}/metrics/latest`                 | both             | E3-10 | Latest values                                     |
| D4  | `GET /api/v1/machines/{ip}/metrics/history`                | both             | E3-10 | Downsampled history                               |
| D5  | `GET /api/v1/machines/{ip}/processes/top`                  | both             | E3-10 | Latest (or nearest earlier) top snapshot          |
| D6  | `GET /api/v1/machines/{ip}/processes/inventory`            | both             | E3-10 | Latest inventory, paged                           |
| D7  | `GET /api/v1/alerts`                                       | both             | E3-10 | Alerts across machines                            |
| D8  | `GET /api/v1/machines/{ip}/alerts`                         | both             | E3-10 | Alerts of one machine                             |
| D9  | `POST /api/v1/machines/{ip}/alerts/{alert_id}/acknowledge` | admin            | E3-10 | The only alert action (acknowledge)               |
| D10 | `GET /api/v1/recommendations`                              | both             | E3-10 | Recommendations across machines                   |
| D11 | `GET /api/v1/machines/{ip}/recommendations`                | both             | E3-10 | Recommendations of one machine                    |
| D12 | `GET /api/v1/alert-rules`                                  | both             | E3-10 | Alert rules and thresholds                        |
| D13 | `GET /api/v1/me`                                           | both             | E3-10 | The caller's user id, role and name               |
| S1  | `GET /api/v1/machines/{ip}/config`                         | admin            | E3-10 | Machine settings: overrides and effective values  |
| S2  | `PUT /api/v1/machines/{ip}/config`                         | admin            | E3-10 | Change a machine's overrides                      |
| S3  | `GET /api/v1/admin/config/defaults`                        | admin            | E3-10 | Default agent configuration                       |
| S4  | `PUT /api/v1/admin/config/defaults`                        | admin            | E3-10 | Change the defaults                               |
| S5  | `PATCH /api/v1/alert-rules/{rule_key}`                     | admin            | E3-10 | Tune an alert rule                                |
| M1  | `POST /api/v1/admin/enrollment-tokens`                     | admin            | E3-8  | Issue a token (returned once)                     |
| M2  | `GET /api/v1/admin/enrollment-tokens`                      | admin            | E3-8  | List tokens (never the token itself)              |
| M3  | `POST /api/v1/admin/enrollment-tokens/{id}/revoke`         | admin            | E3-8  | Expire a token now                                |
| M4  | `GET /api/v1/admin/agents`                                 | admin            | E3-8  | List agents                                       |
| M5  | `POST /api/v1/machines/{ip}/agent/revoke`                  | admin            | E3-8  | Revoke the machine's active agent                 |
| M6  | `POST /api/v1/machines/{ip}/agent/rotate-credential`       | admin            | E3-8  | Issue a new credential (returned once)            |
| M7  | `POST /api/v1/machines/{ip}/agent/request-rotation`        | admin            | E6-6  | Ask the agent to rotate its credential            |
| M8  | `GET /api/v1/admin/audit-events`                           | admin            | E6-12 | The audit trail, newest first, filtered           |
| H1  | `GET /api/v1/health`                                       | none             | E3-4  | Liveness                                          |

Reserved, defined later: the admin audit-log view (E6-12) and user/profile management (see section 11). Every route above is read-only except those with `POST`, `PUT` or `PATCH`; no endpoint mutes, escalates, kills a process, runs a command or changes a host.

## 4. Agent endpoints

Common to A2 to A5: auth is the agent credential (2.3); `reported_ip` is the claim of 2.11; success is `200` unless stated; common errors are `400 validation_failed`, `401` (three codes), `409 agent_ip_mismatch`, `413`, `415`, `429`, `500`, `503`.

### A1 `POST /api/v1/agent/enroll` (story E3-8)

Request:

| Field                             | Type                 | Required | Notes                                               |
| --------------------------------- | -------------------- | -------- | --------------------------------------------------- |
| `enrollment_token`                | string               | yes      | The one-time token. Never logged.                   |
| `reported_ip`                     | IPv4 (2.2)           | yes      | The agent's primary IPv4 (default-route interface). |
| `agent_version`                   | string               | yes      |                                                     |
| `hostname`                        | string               | no       | Display metadata only.                              |
| `os_family`                       | `windows` or `linux` | yes      |                                                     |
| `os_version`, `arch`, `cpu_model` | string               | no       |                                                     |
| `cpu_logical_cores`               | integer > 0          | no       |                                                     |
| `ram_total_bytes`                 | integer > 0          | no       |                                                     |
| `is_vm`                           | boolean              | no       | Absent means unknown.                               |

Response `201`:

| Field                      | Type      | Notes                                                                             |
| -------------------------- | --------- | --------------------------------------------------------------------------------- |
| `agent_id`                 | uuid      | Authentication/audit identity (sent later as `X-Agent-Id`).                       |
| `credential`               | string    | Returned **exactly once**; the server keeps only a hash and cannot show it again. |
| `machine_ip`               | IPv4      | The machine record created or reused for this IP.                                 |
| `server_time`              | timestamp |                                                                                   |
| `config`, `config_version` | see A2    | The agent's initial configuration.                                                |

Outcomes: `201` success; `401 enrollment_token_invalid`; `409 enrollment_token_used`; `410 enrollment_token_expired`; `409 ip_already_claimed` (audited); `400` for validation and IP codes. A successful enrollment creates the machine record for the reported IP (if none exists), the agent, and the first `agent_ip_history` row, and marks the token used, in one transaction. Neither the token nor the credential is ever logged or echoed except the single credential in this response.

### A2 `POST /api/v1/agent/heartbeat` (story E3-9)

Request:

| Field            | Type             | Notes                                                                                                                                                                                          |
| ---------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reported_ip`    | IPv4             | The IP the agent detected now (a claim).                                                                                                                                                       |
| `agent_version`  | string           |                                                                                                                                                                                                |
| `uptime_seconds` | integer >= 0     | Agent process uptime. Transport-only.                                                                                                                                                          |
| `sent_at`        | timestamp        | For clock-skew estimation. Transport-only.                                                                                                                                                     |
| `config_version` | integer          | The version the agent currently runs.                                                                                                                                                          |
| `queue`          | object           | `depth_batches` (int), `size_bytes` (int), `oldest_sample_at` (timestamp or null), `dropped_samples_total` (int). Transport-only; used for diagnostics.                                        |
| `capabilities`   | object           | `gpu_status` (`supported`, `unsupported`, `permission_denied`), `gpu_vendor` (string or null), `gpu_count` (int or null), `gpu_driver_version` (string or null), `has_load_average` (boolean). |
| `system`         | object, optional | Same optional fields as enroll (`hostname`, `os_version`, `arch`, `cpu_model`, `cpu_logical_cores`, `ram_total_bytes`, `is_vm`); sent when they change.                                        |

Response `200`:

| Field               | Type                  | Notes                                                                                                                        |
| ------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `server_time`       | timestamp             | Lets the agent compute clock skew.                                                                                           |
| `machine_ip`        | IPv4                  | The machine record the agent is now associated with (changes after a re-association; use it as `reported_ip`).               |
| `ip_changed`        | boolean               | True when this heartbeat re-associated the agent (a new machine record was created; the old one is unchanged).               |
| `config_version`    | integer               | The current effective version.                                                                                               |
| `config`            | object, optional      | Omitted when the agent's `config_version` equals the current one.                                                            |
| `required_action`   | `none` or `re_enroll` | `re_enroll` when the server has no usable enrollment for this agent.                                                         |
| `rotate_credential` | boolean, optional     | `true` when an admin asked for a credential rotation and none is pending: the agent then calls A6 (E6-6). Omitted otherwise. |

`config` object (all values within their floors and ceilings; defaults shown):

| Field                        | Default   | Floor to ceiling | Maps to                           |
| ---------------------------- | --------- | ---------------- | --------------------------------- |
| `intervals_s.cpu_mem`        | 2         | 1 to 30          | `agent_config.cpu_mem_interval_s` |
| `intervals_s.slow`           | 5         | 2 to 60          | `slow_interval_s`                 |
| `intervals_s.device`         | 30        | 10 to 300        | `device_interval_s`               |
| `intervals_s.batch`          | 5         | 2 to 60          | `batch_interval_s`                |
| `intervals_s.heartbeat`      | 15        | 5 to 15          | `heartbeat_interval_s`            |
| `intervals_s.top_process`    | 5         | 5 to 60          | `top_process_interval_s`          |
| `intervals_s.inventory`      | 30        | 10 to 300        | `inventory_interval_s`            |
| `top_n`                      | 20        | 5 to 50          | `top_n`                           |
| `queue.max_bytes`            | 104857600 | > 0              | `queue_max_bytes`                 |
| `queue.max_age_hours`        | 24        | > 0              | `queue_max_age_hours`             |
| `network_interface_override` | null      | 1 to 128 chars   | `network_interface_override`      |

A heartbeat from a revoked agent is `401 credential_revoked`. A heartbeat updates `machines.last_heartbeat_at`, `agents.last_seen_at`, `agents.agent_version` and `machine_capabilities`.

### A3 `POST /api/v1/agent/metrics` (story E3-6)

Request:

| Field          | Type      | Notes                                                                                                                                                                                                                                                                           |
| -------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batch_id`     | uuid      | Idempotency key (2.10).                                                                                                                                                                                                                                                         |
| `sent_at`      | timestamp | Transport-only (skew diagnostics).                                                                                                                                                                                                                                              |
| `reported_ip`  | IPv4      | The claim of 2.11. Transport-only.                                                                                                                                                                                                                                              |
| `collected_ip` | IPv4      | Optional. The machine the samples belong to when it is not the current IP (queued data of an older IP; default `reported_ip`). Accepted only if `agent_ip_history` shows this agent held it over the first to last sample time, within 5 minutes (`400 collected_ip_not_held`). |
| `fast`         | array     | CPU and RAM samples (2 s cadence), see below. Default `[]`.                                                                                                                                                                                                                     |
| `slow`         | array     | GPU, disk and network totals (5 s cadence). Default `[]`.                                                                                                                                                                                                                       |
| `devices`      | array     | Per-device samples (30 s cadence). Default `[]`.                                                                                                                                                                                                                                |

At least one sample overall (`empty_batch`), at most 500 in total, each `sample_time` within the skew window of 2.9. Every metric field is nullable; `null` means unavailable (R5).

`fast[]`: `sample_time`; `cpu_pct`, `cpu_user_pct`, `cpu_system_pct` (0 to 100); `load_avg_1` (>= 0, Linux only); `mem_used_bytes` (>= 0); `mem_total_bytes` (> 0, transport-only); `swap_used_bytes` (>= 0). If both memory fields are present, `mem_used_bytes` must not exceed `mem_total_bytes` (validation error naming `fast[i].mem_used_bytes`); the API stores `mem_used_pct = mem_used_bytes / mem_total_bytes * 100`, or `null` when either is missing.

`slow[]`: `sample_time`; `gpu_util_pct` (0 to 100), `gpu_mem_used_bytes` (>= 0), `gpu_temp_c` (-50 to 150), `gpu_power_w` (>= 0); `disk_read_bps`, `disk_write_bps` (>= 0); `disk_used_pct_max` (0 to 100); `net_rx_bps`, `net_tx_bps` (>= 0). GPU fields are `null` on a machine without a supported GPU, never `0` (the heartbeat's `capabilities.gpu_status` says why).

`devices[]`: `sample_time`, `kind` (`disk`, `nic` or `gpu`), `device` (1 to 128 chars: volume, interface or GPU index), then only the fields of that kind (others are rejected as unknown): `disk` has `used_bytes`, `total_bytes` (`used_bytes` <= `total_bytes`), `read_bps`, `write_bps`; `nic` has `rx_bps`, `tx_bps`; `gpu` has `util_pct` (0 to 100), `mem_used_bytes`, `temp_c` (-50 to 150).

Response `200`:

| Field               | Type      | Notes                                                                                        |
| ------------------- | --------- | -------------------------------------------------------------------------------------------- |
| `batch_id`          | uuid      | Echo.                                                                                        |
| `already_accepted`  | boolean   | True when this `batch_id` was accepted before; the counts below are those of the first time. |
| `accepted`          | object    | `fast`, `slow`, `devices`: samples stored.                                                   |
| `duplicate_samples` | integer   | Samples skipped because the same machine and sample time already existed.                    |
| `server_time`       | timestamp |                                                                                              |

Example (abridged):

```json
{
  "batch_id": "0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11",
  "sent_at": "2026-12-03T10:15:05.000Z",
  "reported_ip": "10.0.0.11",
  "fast": [
    {
      "sample_time": "2026-12-03T10:15:00.000Z",
      "cpu_pct": 12.5,
      "mem_used_bytes": 6000000000,
      "mem_total_bytes": 17179869184
    }
  ],
  "slow": [
    {
      "sample_time": "2026-12-03T10:15:00.000Z",
      "gpu_util_pct": null,
      "net_rx_bps": 20000,
      "net_tx_bps": 8000
    }
  ],
  "devices": [
    {
      "sample_time": "2026-12-03T10:15:00.000Z",
      "kind": "disk",
      "device": "/",
      "used_bytes": 52428800000,
      "total_bytes": 107374182400
    }
  ]
}
```

### A4 `POST /api/v1/agent/processes/top` (story E3-7)

Request: `batch_id`, `sent_at`, `reported_ip`, and `snapshots` (1 to 100) where each snapshot is `{ sample_time, by_cpu, by_memory }`. `by_cpu` and `by_memory` are **ranked lists** (rank = position + 1), each at most 50 entries and at most the machine's `top_n`; an entry is `{ pid, name, cpu_pct, mem_bytes }` (`pid` integer > 0; `name` 1 to 255; `cpu_pct` >= 0, may exceed 100 on multi-core hosts; `mem_bytes` >= 0; the last two nullable). A process in both lists is stored once with both ranks. Unknown fields (for example `command_line`, `environment`, `user`) are rejected. Response `200`: `batch_id`, `already_accepted`, `accepted` (snapshots stored), `duplicate_samples`, `server_time`. Extra error: `400 top_n_exceeded`. Added in E7-7 (additive): optional `collected_ip` (as A3), and every `sample_time` must be within the skew window of 2.9 (`400 sample_in_future`, `400 sample_too_old`). A snapshot time that already has rows is a duplicate: skipped and counted, its processes are not added to it.

### A5 `POST /api/v1/agent/processes/inventory` (story E3-7)

Request: `batch_id`, `sent_at`, `reported_ip`, `captured_at`, and `processes` (0 to 5000) of `{ pid, name, cpu_pct, mem_bytes, started_at }` (`started_at` is a timestamp, nullable; a process is identified by `pid` plus `started_at` because PIDs are reused). Strict, no other fields. Response `200`: `batch_id`, `already_accepted`, `process_count`, `server_time`. Added in E7-7 (additive): optional `collected_ip` (as A3), and `captured_at` must be within the skew window of 2.9 (a future time would stop every later inventory from replacing it). The latest inventory per machine is kept in `process_inventory_current` (an older `captured_at` never replaces a newer one) and every inventory also goes to the rolling history.

## 5. Dashboard read endpoints (story E3-10)

All are `GET`, role both, with `401 session_invalid`, `404 machine_not_found` (machine-scoped), `400` and `500`. `{ip}` follows 2.2.

**D1 machine list.** Query: `status` (`online`, `offline`, `stale`), `os_family`, `q` (IP prefix or hostname substring, at most 64 chars), `sort` (`ip` default, numeric order; `hostname`; `last_heartbeat_at`), `order` (`asc` default or `desc`), paging (2.6). Item: `ip`, `hostname`, `os_family`, `status` (derived: offline at 45 s without a heartbeat, stale after 24 h, no heartbeat yet is offline), `first_seen_at`, `last_heartbeat_at`, `last_sample_at` (newest fast sample, or null), and a `summary` of the latest `cpu_pct`, `mem_used_pct`, `disk_used_pct_max`, `gpu_util_pct` (each a number or null), `open_alerts` (integer, alerts with status `open`; acknowledged ones are not counted). Also `agent_state` (additive, E7-5): `active` (an active agent holds this IP), `moved` (its agent now holds another IP), `revoked`, or `none` (no agent was ever enrolled); it exposes no `agent_id`. The `q` filter is case-insensitive and its `%` and `_` are literal. `limit` above 200 is a `400`. A cursor is bound to the `sort` and `order` it was issued for (another sort or order is a `400`); machines without a hostname or heartbeat sort last in both orders.

**D2 machine detail.** The list fields plus `os_version`, `arch`, `cpu_model`, `cpu_logical_cores`, `ram_total_bytes`, `is_vm`, and `capabilities` (`gpu_status`, `gpu_vendor`, `gpu_count`, `gpu_driver_version`, `has_load_average`, `detected_at`). It never contains `agent_id` or any credential data: viewers cannot read agents (that is admin-only, M4). Additive in E7-5: `replaced_by_ip` (the IP now held by this record's agent when `agent_state` is `moved`, else null) and `ip_history`, at most 20 associations of agents with this IP, newest first: `assigned_at`, `ended_at` (null = current), `reason` (`enrollment`, `ip_change`, `reinstall`, `manual`) and `previous_ip` (the IP the same agent held before, null for a first enrollment). IPs and times only. A record whose agent moved goes `offline` after 45 s and `stale` after 24 h like any silent record; its data stays readable. There is no route that creates, renames, merges or deletes a machine.

**D3 latest metrics.** `machine_ip`, then one object per group, each with `available` and its own `sampled_at`: `cpu` (`cpu_pct`, `cpu_user_pct`, `cpu_system_pct`, `load_avg_1`), `memory` (`used_bytes`, `total_bytes` from the machine record, `used_pct`, `swap_used_bytes`), `gpu` (`util_pct`, `mem_used_bytes`, `temp_c`, `power_w`), `disk` (`read_bps`, `write_bps`, `used_pct_max`, `volumes[]` of `{ device, used_bytes, total_bytes, read_bps, write_bps }`), `network` (`rx_bps`, `tx_bps`, `interfaces[]` of `{ device, rx_bps, tx_bps }`) and `gpus[]` of `{ device, util_pct, mem_used_bytes, temp_c }`. A group with no data is `{ "available": false, ... all values null }`, never zero.

**D4 history.** Query: `range` or `from` and `to` (2.7), `groups` (comma list of `cpu`, `memory`, `gpu`, `disk`, `network`; default all). Response: `machine_ip`, `from`, `to`, `bucket_seconds`, `source` (`raw` or `rollup`), `points[]` ascending by `t` (bucket start). Each point has `t` and, per requested group, `avg`, `min`, `max` of its main value: `cpu_pct`, `mem_used_pct`, `gpu_util_pct`; plus `disk_used_pct_max` (max), `disk_read_bps` and `disk_write_bps` (avg), `net_rx_bps` and `net_tx_bps` (avg). Values are null when the machine never reported them in that bucket. Empty buckets are omitted (2.8).

**D5 top processes.** Query: optional `at` (timestamp; the newest snapshot at or before it; default newest). Response: `machine_ip`, `sampled_at`, `by_cpu[]` and `by_memory[]` of `{ rank, pid, name, cpu_pct, mem_bytes }`. After 24 hours snapshots are one per minute (decision L), so `sampled_at` can be up to a minute earlier than `at`.

**No data yet (D5, D6; E7-11, approved).** A registered machine without any top-process snapshot at or before `at` (D5) or without an inventory (D6) is `404 process_data_not_found`; an unknown IP stays `404 machine_not_found`. The response schemas are unchanged.

**D6 inventory.** Query: `sort` (`cpu_pct` default descending, `mem_bytes`, `name`, `pid`), `order`, paging. Response: `machine_ip`, `captured_at`, `process_count`, `items[]` of `{ pid, name, cpu_pct, mem_bytes, started_at }`, `next_cursor`. The cursor is tied to one `captured_at`; if a newer inventory arrives between pages the next call fails with `cursor_expired` and the client restarts from the first page.

**D7 and D8 alerts.** Query: `status` (`open`, `acknowledged`, `cleared`, or `active`, which returns open and acknowledged alerts together), `severity`, `rule_key`, `machine_ip` (D7 only), sort `opened_at` descending, paging. Item: `id`, `machine_ip`, `rule_key`, `severity` (`warning` or `critical`), `status`, `opened_at`, `acknowledged_at`, `acknowledged_by` (`{ user_id, display_name }` or null), `cleared_at`, `evidence` (object of the values that triggered it).

**D9 acknowledge.** No body. `200` returns the alert. Acknowledging an already acknowledged alert returns `200` unchanged (idempotent); a cleared alert is `409 alert_already_cleared`; an unknown id on that machine is `404 alert_not_found`. Role admin only (`403 forbidden` for a viewer). This is the only state-changing alert action in release 1: no mute and no escalation.

**D10 and D11 recommendations.** Query: `machine_ip` (D10), `alert_id`, `resolved` (boolean), sort `created_at` descending, paging. Item: `id`, `machine_ip`, `alert_id` (or null), `rule_key`, `title`, `detail`, `evidence` (never empty), `created_at`, `resolved_at`.

**D12 alert rules.** `items[]` of `{ rule_key, metric, warning_threshold, critical_threshold, window_seconds, clear_points, cooldown_seconds, enabled }` (thresholds nullable).

**D13 current user.** `{ user_id, role, display_name }`. The web app uses it to decide which actions to show; the API still enforces roles itself.

**H1 health.** `{ "status": "ok" }`, no dependency detail.

## 6. Settings and administration

**S1 machine settings.** `{ machine_ip, overrides, effective, effective_version, updated_at, updated_by }`. `overrides` has the same shape as the `config` of A2 with every value nullable (`null` means "use the default"); `effective` is the resolved configuration (override or default).

**S2 change overrides.** `PUT` with the full `overrides` object; omitted keys mean `null`. Values outside their floor and ceiling are `400 validation_failed` naming the field. Response: the S1 document. A change that alters a value increases `effective_version`, which agents pick up through the heartbeat; an identical `PUT` changes nothing.

**S3 and S4 defaults.** The same shapes without `machine_ip` (defaults are never null). `PUT` validates the same floors and ceilings. As built (E7-8): the defaults carry no `network_interface_override` (an interface name belongs to one host), so S4 answers `400 validation_failed` for a non-null value (path `network_interface_override`); S3 always returns `null` there. Saving the defaults or a machine's overrides unchanged raises no version and writes no audit row; a real change is audited (`config.machine_updated`, `config.defaults_updated`). The effective version of a machine is the defaults' version plus the machine's override version minus one, so the first override row of a machine starts at version 2.

**S5 tune an alert rule.** `PATCH` with any of `warning_threshold`, `critical_threshold`, `window_seconds`, `clear_points`, `cooldown_seconds`, `enabled`; `rule_key` and `metric` cannot change. A warning threshold must be below the critical one. Response: the rule.

**M1 issue a token.** Body: `bound_cidr` (**required**: an IPv4 network such as `192.168.1.0/24`, prefix 8 to 32, no host bits set; there is no "any network"), `expires_in_hours` (1 to 168, default 24), `label` (optional, at most 100). Response `201`: `id`, `token` (**returned once**; only its SHA-256 is stored), `expires_at`, `label`, `bound_cidr`, `created_at`. The token is `smdt_` followed by 43 URL-safe characters (256 random bits). The agent that redeems it inherits `bound_cidr` and may claim only IPs inside it (`403 ip_not_allowed`). The issue is audited (`enrollment_token.issued`; the label is never written to the audit log).

**M2 list tokens.** Query: `status` (`valid`, `used`, `expired`), paging, newest first. Item: `id`, `label`, `bound_cidr`, `created_at`, `expires_at`, `used_at`, `used_by_agent_id`, `status`, `created_by` (`{ user_id, display_name }`). The token itself is never returned again.

**M3 revoke a token.** Sets the expiry to now and audits it (`enrollment_token.revoked`); `200` returns the token's list item; repeating it changes nothing. `404 token_not_found`; revoking a used token is `409 enrollment_token_used`.

**M4 list agents.** Paging, newest first. Item: `agent_id`, `status` (`active` or `revoked`), `enrolled_at`, `credential_rotated_at`, `revoked_at`, `agent_version`, `last_seen_at`, `machine_ip` (the IP of its open history row, or null once revoked), `bound_cidr` (the network it may claim IPs in), `rotation` (`none`, `requested` when an admin asked for a rotation, `pending` when the agent registered its next credential). `agent_id` is here as the authentication and lifecycle identity; it is not a machine key.

**M5 revoke.** `POST /api/v1/machines/{ip}/agent/revoke`, no body. Revokes the agent that is active on that IP, releases the IP (so a new agent can enroll), and writes an audit event. `200`: `agent_id`, `status`, `revoked_at`. `404 no_active_agent`. From that moment its credential is rejected with `401 credential_revoked`.

**M6 rotate.** `POST /api/v1/machines/{ip}/agent/rotate-credential`, no body. Issues a new credential for the agent active on that IP; the old one stops working **immediately** (the database holds one credential hash per agent). `200`: `agent_id`, `credential` (**returned once**), `credential_rotated_at`. The admin delivers the new credential to the host. This is the emergency path (a suspected leak); the graceful path is M7 and A6.

**M7 request a rotation.** `POST /api/v1/machines/{ip}/agent/request-rotation`, no body. Marks the agent active on that IP as asked to rotate (audited; asking again changes nothing). The agent's next heartbeat response carries `rotate_credential: true` until it has registered a new credential. `200`: `agent_id`, `rotation` (`requested` or `pending`), `rotation_requested_at`. `404 no_active_agent`.

**M8 audit events.** `GET /api/v1/admin/audit-events`, admin only. Query: `action` (exact, for example `agent.revoked`), `machine_ip`, `actor_type` (`user`, `agent`, `system`), `from` (inclusive) and `to` (exclusive) as UTC timestamps, `limit` and `cursor`. Newest first, paged by an opaque cursor over the event id, so paging is stable while events keep arriving. Item: `id`, `occurred_at`, `actor_type`, `actor_user_id`, `actor_agent_id`, `action`, `machine_ip`, `request_id` (the `X-Request-Id` of the request that caused it), `details`. The log never holds a secret and this endpoint adds none; it is read only.

**A6 register the next credential.** `POST /api/v1/agent/credential/rotate`, authenticated with the current credential. Body: `new_credential_hash`, the SHA-256 (64 lowercase hex characters) of a credential the **agent generated itself**: the server never sees the secret until the agent uses it. Valid for 10 minutes beside the current credential; the same hash again changes nothing, a different one replaces it. The first successful request made with the new credential promotes it (the old one is refused from that moment); if it is never used the pending credential expires, the old one stays valid, an audit event records it and the heartbeat asks again. `200`: `rotation_expires_at`. `409 rotation_not_requested` when no admin asked; `400` for a value that is not a digest or equals the current credential.

## 7. Role matrix

| Endpoints            | viewer | admin | agent |
| -------------------- | ------ | ----- | ----- |
| H1 health            | yes    | yes   | yes   |
| A1 enroll            | no     | no    | token |
| A2 to A6             | no     | no    | yes   |
| D1 to D8, D10 to D13 | yes    | yes   | no    |
| D9 acknowledge       | no     | yes   | no    |
| S1 to S5             | no     | yes   | no    |
| M1 to M8             | no     | yes   | no    |

The API enforces this itself (the backend is the trusted boundary); the row level security policies in the database (SMD-19) are a second layer and agree with it: viewers read monitoring data, admins also read and manage agents, tokens, configuration and alert rules, and acknowledge alerts.

## 8. Payload fields mapped to the database (data dictionary)

"Transport-only" means the field is validated and used by the API but not stored as a column.

**A1 enroll**

| Field                                                                                                       | Destination                                                                                             |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `enrollment_token`                                                                                          | looked up against `enrollment_tokens.token_hash` (hash only); transport-only                            |
| `reported_ip`                                                                                               | `machines.ip_address` (primary key); `agent_ip_history.machine_ip`                                      |
| `agent_version`                                                                                             | `agents.agent_version`                                                                                  |
| `hostname`, `os_family`, `os_version`, `arch`, `cpu_model`, `cpu_logical_cores`, `ram_total_bytes`, `is_vm` | the same-named `machines` columns                                                                       |
| response `agent_id`, `credential`                                                                           | `agents.agent_id`; `credential` is transport-only (only its hash is stored in `agents.credential_hash`) |
| response `config`, `config_version`                                                                         | `effective_agent_config` view                                                                           |

**A2 heartbeat**

| Field                                  | Destination                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `reported_ip`                          | claim; may create `machines` and `agent_ip_history` rows                                               |
| `agent_version`                        | `agents.agent_version`                                                                                 |
| (arrival time)                         | `machines.last_heartbeat_at`, `agents.last_seen_at`                                                    |
| `capabilities.*`                       | `machine_capabilities.gpu_status`, `gpu_vendor`, `gpu_count`, `gpu_driver_version`, `has_load_average` |
| `system.*`                             | `machines` columns of A1                                                                               |
| `uptime_seconds`, `sent_at`, `queue.*` | transport-only                                                                                         |
| `config_version`                       | compared with `effective_agent_config.effective_version`; transport-only                               |
| response `config.*`                    | `effective_agent_config` columns (`cpu_mem_interval_s` ... `network_interface_override`)               |

**A3 metrics batch**

| Field                                                                                                                                                        | Destination                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `batch_id`                                                                                                                                                   | `ingest_batches.batch_id`                                                                                        |
| (counts and first/last sample time)                                                                                                                          | `ingest_batches.sample_count`, `first_sample_at`, `last_sample_at`; `received_at` is server time                 |
| (authenticated agent)                                                                                                                                        | `ingest_batches.agent_id`; (resolved machine) `ingest_batches.machine_ip`                                        |
| `sent_at`, `reported_ip`                                                                                                                                     | transport-only                                                                                                   |
| `fast[].sample_time`                                                                                                                                         | `metric_samples_fast.sampled_at`                                                                                 |
| `fast[].cpu_pct`, `cpu_user_pct`, `cpu_system_pct`, `load_avg_1`, `mem_used_bytes`, `swap_used_bytes`                                                        | same-named columns of `metric_samples_fast`                                                                      |
| `fast[].mem_total_bytes`                                                                                                                                     | transport-only; used to compute `metric_samples_fast.mem_used_pct`                                               |
| `slow[].sample_time`                                                                                                                                         | `metric_samples_slow.sampled_at`                                                                                 |
| `slow[].gpu_util_pct`, `gpu_mem_used_bytes`, `gpu_temp_c`, `gpu_power_w`, `disk_read_bps`, `disk_write_bps`, `disk_used_pct_max`, `net_rx_bps`, `net_tx_bps` | same-named columns of `metric_samples_slow`                                                                      |
| `devices[].sample_time`, `kind`, `device`                                                                                                                    | `metric_device_samples.sampled_at`, `kind`, `device`                                                             |
| `devices[]` kind fields                                                                                                                                      | `used_bytes`, `total_bytes`, `read_bps`, `write_bps`, `rx_bps`, `tx_bps`, `util_pct`, `mem_used_bytes`, `temp_c` |

**A4 top processes**

| Field                                       | Destination                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `batch_id`                                  | `ingest_batches.batch_id` (with `sample_count` 0 and `process_snapshot_count` = snapshots) |
| `snapshots[].sample_time`                   | `process_top_snapshots.sampled_at`                                                         |
| entry `pid`, `name`, `cpu_pct`, `mem_bytes` | same-named columns                                                                         |
| list position in `by_cpu` / `by_memory`     | `cpu_rank` / `mem_rank`                                                                    |
| `sent_at`, `reported_ip`                    | transport-only                                                                             |

**A5 inventory**

| Field                    | Destination                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `batch_id`               | `ingest_batches.batch_id`                                                                                    |
| `captured_at`            | `process_inventory_current.captured_at`, `process_inventory_history.captured_at`                             |
| `processes[]`            | `processes` (jsonb) with `process_count` = length; items `pid`, `name`, `cpu_pct`, `mem_bytes`, `started_at` |
| `sent_at`, `reported_ip` | transport-only                                                                                               |

**Dashboard and settings models** map to: machines and `machine_status` (D1, D2), `machine_capabilities` (D2), `metric_samples_fast`/`slow`/`device` and `metric_rollups_hourly` (D3, D4), `process_top_snapshots` (D5), `process_inventory_current` (D6), `alerts` and `recommendations` (D7 to D11), `alert_rules` (D12, S5), `profiles` (D13, `acknowledged_by`), `agent_config` and `agent_config_defaults` (S1 to S4), `enrollment_tokens` (M1 to M3), `agents` and `agent_ip_history` (M4 to M6). Derived fields (`status`, `open_alerts`, summaries, buckets) are computed by the API and have no column.

## 9. Versioning policy (story E3-2)

The full policy is in [versioning-policy.md](versioning-policy.md); this section is its summary.

- **Additive (allowed within `/api/v1`):** a new endpoint; a new optional request field; a new response field; a new value in a _request_ enumeration. Clients (agent and web) must ignore response fields they do not know.
- **Breaking (needs `/api/v2` or an agreed migration):** removing or renaming a field; changing a field's type, unit or meaning; making an optional request field required; tightening a limit or a range; changing a status code or the meaning of an error code; adding a value to a _response_ enumeration that clients must handle.
- **Strict requests:** ingestion payloads reject unknown fields (privacy, R3). A newer agent therefore never sends a field the API does not know yet: deploy the API first, then agents.
- **Old agents:** the API supports every agent version it has enrolled until an upgrade window is announced; `agent_version` is sent in A1 and A2. A version path is retired only after no active agent uses it.
- **Enforcement:** the contract packages (`api-contracts`) are the single definition; `apps/agent`, `apps/api` and `apps/web` import the same schemas, and TypeScript types are inferred from the Zod schemas (no second interface). CI compares the generated JSON Schema of every contract with a committed baseline (E3-11) and fails on a removed or renamed required field unless the version path is bumped.
- **Package layout:** `packages/api-contracts` holds the endpoint schemas and request/response definitions; `packages/shared-types` holds enumerations, constants (limits, defaults, floors and ceilings) and the error-code catalog; `packages/validation` keeps its helpers, split into subpath exports so browser-safe schemas are never bundled with server-only code (`process.exit`, environment access). Packages are built to `dist` (ESM and declarations) with an `exports` map; source consumption remains for development. One import style (the `.js` extension in relative imports, as the apps use) applies everywhere.

## 10. Proposals: options, recommendation, approval

All recommendations were approved by the product owner on 2026-12-03 ("go with all your recommendations").

| #   | Proposal                                         | Options considered                                                                 | Recommendation (approved)                                                                                                                    |
| --- | ------------------------------------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Agent authentication                             | Bearer + separate agent id header; credential that embeds the agent id; mutual TLS | `Authorization: Bearer <credential>` plus `X-Agent-Id` (mTLS is a later hardening)                                                           |
| 2   | Where the idempotency key lives                  | `batch_id` in the body; `Idempotency-Key` header                                   | `batch_id` UUID in the body (it is also the ledger key)                                                                                      |
| 3   | Duplicate batch response                         | `200` with `already_accepted: true`; `409`                                         | `200` with `already_accepted: true` (a retry after a lost acknowledgement must look like success)                                            |
| 4   | Limits                                           | 1 MB / 500 samples; larger; smaller                                                | 1 MiB and 500 samples per batch (a 24 h offline queue is about 90 requests)                                                                  |
| 5   | Timestamp format                                 | RFC 3339 with milliseconds; epoch milliseconds; microseconds                       | RFC 3339 UTC with milliseconds                                                                                                               |
| 6   | IPv6 in paths                                    | percent-encode colons; bracket form; reject                                        | percent-encode colons; IPv4-only reporting                                                                                                   |
| 7   | Chart range to bucket                            | raw only; rollups for 7 d and up; more rollup tiers                                | table in 2.7                                                                                                                                 |
| 8   | Batch shape                                      | one object with every field; three arrays matching the tables                      | three arrays (`fast`, `slow`, `devices`)                                                                                                     |
| 9   | Per-agent sequence number                        | keep (needs storage); drop                                                         | drop: `batch_id` gives idempotency and the ledger has first/last sample time                                                                 |
| 10  | Process endpoints and the ledger                 | one combined batch; separate endpoints each recorded in the ledger                 | separate endpoints, each in `ingest_batches`                                                                                                 |
| 11  | Top-process shape                                | one list of at most N; two ranked lists each at most N                             | two ranked lists (a snapshot can hold up to 2N distinct processes); N from the machine's configuration                                       |
| 12  | RAM used greater than total                      | store the total per sample; derive and check in the API                            | `mem_total_bytes` is transport-only; the API derives `mem_used_pct`                                                                          |
| 13  | Heartbeat configuration                          | the six intervals in the ticket; mirror the database                               | mirror all seven intervals, `top_n`, queue limits and the interface override with floors and ceilings                                        |
| 14  | Who re-associates an IP                          | any endpoint; enroll and heartbeat only                                            | enroll and heartbeat only; data endpoints answer `agent_ip_mismatch`                                                                         |
| 15  | Admin settings in release 1                      | defer; include config and alert-rule contracts                                     | include (S1 to S5): the dashboard has a settings page and the database already allows it (the ticket gave no recommendation; see section 11) |
| 16  | Rollups for 7 d and 30 d                         | raw only; rollups for 7 d and up                                                   | rollups for 7 d and up (reverses the earlier note that rollups serve only data older than 30 days)                                           |
| 17  | Clock skew and sample window                     | reject; accept and flag; widen                                                     | reject more than 5 minutes ahead or older than 30 days; out-of-order accepted                                                                |
| 18  | IP strictness                                    | match the database; stricter                                                       | stricter: no leading zeros, `240.0.0.0/4` reserved                                                                                           |
| 19  | Credential and rotation shape (E3-8 before E6-1) | decide now; wait for E6-1                                                          | decide the shapes now (opaque credential, headers, immediate invalidation on rotation); hashing and storage stay in E6-1                     |

## 11. Details I chose without an explicit recommendation (please confirm)

1. **Whole-batch rejection.** One invalid sample rejects the whole batch with a non-retryable `400`; the agent drops that batch (section 2.10). The alternative is partial acceptance, which is more complex and conflicts with "acknowledge only what is persisted".
2. **Inventory body limit 2 MiB.** 5000 processes with long names can exceed 1 MiB, so `processes/inventory` is the one exception to the 1 MiB rule.
3. **Admin settings (#15)** are included in release 1. The user/profile management endpoints (invite a user, change a role, disable a user) are **not** included: users come from Supabase Auth and are not in any E3 story. The retention settings (`inventory_history_hours`, `closed_alert_days`) also have no endpoint yet; they remain database settings.
4. **Machine-scoped admin actions.** Revoke and rotate use `/machines/{ip}/agent/...` so that no route carries an `agent_id`; `agent_id` appears only as an attribute in M4, M5 and M6 responses.
5. **Error details:** distinct codes for an unknown, used and expired enrollment token (`401`, `409`, `410`); a token is a high-entropy secret, so the distinction is not an enumeration risk. Cursor lifetime 15 minutes. Problem `type` is `urn:smd:problem:<code>`.
6. **Extra endpoints** not named in the tickets: `GET /api/v1/me` (D13) and `GET /api/v1/health` (H1).
7. **Alert listing:** `status=active` returns open and acknowledged alerts together.
8. **Capabilities travel in the heartbeat only**, not in each metrics batch. Ticket E3-6 AC2 ("capability says unsupported") is met by the pair: GPU fields `null` in the batch and `gpu_status` in the heartbeat.
9. **Rollup weighting.** `metric_rollups_hourly.sample_count` counts fast and slow rows together, so a 2-hour bucket made of two hourly rows is a simple combination of their averages, accurate when both hours have similar data volume. E7-10 documents the approximation.
10. **Naming:** `snake_case` properties; `groups` (not `metrics`) selects history series.

Deferred: IPv6 reporting, WebSockets/SSE (not in release 1), an OpenAPI document generated from the schemas, the audit-log read endpoint (E6-12), user management.

## 12. Acceptance criteria of SMD-23, traced

| Criterion                                                                      | Where                                                                 |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| 1. Every endpoint lists method, path, auth, request, response and status codes | sections 3 to 6 and the error catalog in 2.5                          |
| 2. No field named `machine_id`; `agent_id` only for authentication and audit   | rules R1 and R2; A1 response, M4 to M6 (attribute only), `X-Agent-Id` |
| 3. Each proposal has options, a recommendation and a recorded approval         | section 10                                                            |
| 4. Every payload field maps to a column or is marked transport-only            | section 8                                                             |
| 5. Negative: E3-6 to E3-10 not started and no route implemented until approved | status block at the top; nothing is implemented by this change        |

## As built (E9-2 and E9-3, stories SMD-114 and SMD-115; additive changes only)

- **D7/D8 alert** gains an optional `subject` (`''` or absent: machine-wide; the volume name or GPU index otherwise).
- **D12 alert rule** gains an optional `version` (bumped on every real change).
- **S5 update an alert rule** is served: admin only, body validated, versioned by a database trigger and audited as `alert_rule.updated`. An identical request changes and audits nothing. Refusals: `400` (a field outside its bounds, the field is named), `403 forbidden` (viewer), `404 alert_rule_not_found`. Windows are multiples of 15 seconds (0 to 3600).
- The heartbeat route stores the agent's reported queue depth best effort (`app.record_agent_queue`); a failure there never fails the heartbeat.
