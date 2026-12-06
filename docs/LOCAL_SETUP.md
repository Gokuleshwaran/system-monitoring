# Running the whole stack on one machine (Windows, PowerShell)

_Verified on 2026-12-06 on Windows 11 with Docker Desktop 29, Node 24 and pnpm 12. Release 1 has no packaging yet (no Dockerfile or compose file; E10), so everything runs as local processes. This is the first end-to-end run of agent -> API -> database that has been done by hand._

**What you get:** a real agent on your machine reports to a real local API and database, and you read the data back through the API. The dashboard only has sign-in and an empty app shell (the data pages are E8 SMD-97 onwards), so proof of life comes from the API and the database, not from the UI.

You need five terminals: Supabase (one-off), API, TLS proxy, web, agent. Run everything from the repo root unless noted.

## 0. Prerequisites

- Docker Desktop running (`docker info` works), Node 22.15 or newer, pnpm, `openssl` (Git for Windows includes it).
- `pnpm install`, then `pnpm build:packages`.

## 1. Supabase (database and auth)

```powershell
pnpm exec supabase start      # first run pulls several images
pnpm exec supabase db reset   # applies the 22 migrations and seed.sql (also sets the smd_api dev password)
pnpm exec supabase status     # shows the URLs and the anon key
```

API `http://127.0.0.1:54321`, database port `54322`, Studio `http://127.0.0.1:54323`. The keys printed are the public local-development defaults.

## 2. API

The API has no `start` script, so build it and run the output:

```powershell
pnpm exec tsc -p apps/api/tsconfig.json --outDir apps/api/dist --declaration false
$env:SUPABASE_URL  = 'http://127.0.0.1:54321'
$env:DATABASE_URL  = 'postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres'
$env:WEB_ORIGINS   = 'http://127.0.0.1:3000'
$env:API_PORT      = '4000'
node apps/api/dist/index.js
```

**Do not set `SUPABASE_JWT_SECRET`.** Local Supabase signs tokens with ES256 and publishes its key at `/auth/v1/.well-known/jwks.json`; setting the secret forces HS256 and every sign-in fails with `401 session_invalid`.

Check: `http://localhost:4000/api/v1/health` returns `{"status":"ok"}` and `/ready` returns `{"status":"ready"}`.

## 3. Web

Create `apps/web/.env.local` (gitignored):

```text
NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
NEXT_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY from supabase status>
```

```powershell
pnpm --filter @smd/web dev
```

Open `http://127.0.0.1:3000` (use `127.0.0.1`, not `localhost`: it must match the Supabase `site_url` and `WEB_ORIGINS`).

## 4. An admin user

The seeded users (`admin@example.test`, `viewer@example.test`) have no password and cannot sign in. Sign up a new user in the login form (signup is open and needs no email confirmation), then give them a profile. A new user has no profile and no role until you do:

```powershell
docker exec supabase_db_system-monitoring-dashboard psql -U postgres -c "insert into app.profiles (user_id, role, display_name) values ('<user id from auth.users>', 'admin', 'Local Admin')"
```

Find the id with `select id, email from auth.users;`. Check by signing in and calling `GET /api/v1/me`, which should answer with `"role": "admin"`.

## 5. Local HTTPS for the agent

The agent only talks `https://` and the API has no TLS, so put a small TLS proxy in front of it.

```powershell
mkdir $env:TEMP\smd-tls; cd $env:TEMP\smd-tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=localhost" `
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" -addext "basicConstraints=critical,CA:TRUE" `
  -keyout key.pem -out cert.pem
```

Save as `tls-proxy.mjs` in the same folder and run `node tls-proxy.mjs .` there:

```js
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
const dir = process.argv[2];
https
  .createServer(
    {
      key: fs.readFileSync(`${dir}/key.pem`),
      cert: fs.readFileSync(`${dir}/cert.pem`),
      minVersion: 'TLSv1.2',
    },
    (req, res) => {
      const up = http.request(
        {
          host: '127.0.0.1',
          port: 4000,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, 'x-forwarded-proto': 'https' },
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      up.on('error', () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(up);
    },
  )
  .listen(4443, '127.0.0.1');
```

## 6. Enroll and run the agent

Find this machine's IPv4: `node apps/agent/dist/index.js diagnostics` (the `primary_ipv4` field; build first with the `tsc` command below). Mint a token for a network that contains it, as the admin user (the token is shown once and bound to that network):

```powershell
pnpm exec tsc -p apps/agent/tsconfig.json --outDir apps/agent/dist --declaration false
$jwt = '<access token of the admin user>'
$r = Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/v1/admin/enrollment-tokens `
  -Headers @{ Authorization = "Bearer $jwt"; 'Content-Type' = 'application/json' } `
  -Body (@{ bound_cidr = '<your /24, for example 192.168.1.0/24>'; expires_in_hours = 1 } | ConvertTo-Json)

$env:API_BASE_URL     = 'https://localhost:4443'
$env:AGENT_CA_FILE    = "$env:TEMP\smd-tls\cert.pem"
$env:AGENT_QUEUE_DIR  = "$env:LOCALAPPDATA\smd-agent-local\queue"
New-Item -ItemType Directory -Force $env:AGENT_QUEUE_DIR | Out-Null
$r.token | node apps/agent/dist/index.js enroll --token-stdin     # token never goes on a command line
node apps/agent/dist/index.js                                      # run the agent
```

Get an access token with `POST http://127.0.0.1:54321/auth/v1/token?grant_type=password` (header `apikey: <anon key>`, body `{"email":...,"password":...}`).

Enrollment worked as a normal (non-elevated) user: the credential goes to `%ProgramData%\SmdAgent\credentials`, protected with DPAPI and a restricted ACL. Run from an elevated shell if your policy blocks that.

## 7. Check that data flows

```powershell
docker exec supabase_db_system-monitoring-dashboard psql -U postgres `
  -c "select ip_address, hostname, last_heartbeat_at from app.machines" `
  -c "select count(*), max(sampled_at) from app.metric_samples_fast"
```

Then, with the admin token: `GET /api/v1/machines`, `/machines/{ip}/metrics/latest`, `/machines/{ip}/processes/top`. Observed result: the machine `online`, CPU and memory values, GPU capability, and a ranked process list.

## 8. Stop and clean up

Stop the agent, proxy, web and API with Ctrl+C, then `pnpm exec supabase stop`. `pnpm exec supabase db reset` wipes the database again. The agent credential stays in `%ProgramData%\SmdAgent`; after a database reset it no longer matches anything, so remove that folder and enroll again.

## Problems found during this run

| Symptom                                                                                                           | Cause                                                                                        | Status                                                             |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Heartbeat `400 validation_failed` at `capabilities.gpu_status`; no metrics arrive on a machine with an NVIDIA GPU | The agent reported the GPU vendor as `nvidia`, but the API and the database require `NVIDIA` | Fixed in `apps/agent/src/collectors/gpu/nvidia.ts` (and its tests) |
| `401 session_invalid` on every dashboard call                                                                     | `SUPABASE_JWT_SECRET` was set; local Supabase uses ES256 with JWKS                           | Do not set it locally                                              |
| Seeded users cannot sign in                                                                                       | They have no password or identity                                                            | Sign up a new user and add a profile (step 4)                      |

## Not yet verified

- Sign-in through the browser form (the same flow was exercised by calling the Supabase auth API directly).
- The per-device lists (`volumes`, `interfaces`, `gpus`) were still empty in the first readings, which is expected for the 30 s device interval; GPU utilization showed `null` on the first sample. Neither was investigated further.
- A long run: queueing during an outage, replay, credential rotation, IP change.
