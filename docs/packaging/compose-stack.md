# The Compose stack (E10-9, E10-10, E10-11)

Decision W (`docs/packaging/design.md` sections 3.7 to 3.11). The server side on **one Docker host**: a reverse proxy with TLS, the dashboard, the API and the evaluation worker. Hosted Supabase is not part of it. Files are in `infrastructure/compose/`.

```text
                    internet / LAN
                          |
                 80, 443  |   the only published ports
                    +-----v------+
   edge network     |   proxy    |  Caddy: TLS, HSTS, /api/* -> api, everything else -> web
                    +--+------+--+
                       |      |        backend network 172.30.0.0/24 (no published ports)
              +--------v-+  +-v--------+      +-----------+
              |   web    |  |   api    |      |  worker   |
              +----------+  +----+-----+      +-----+-----+
                                 +--------+---------+
                                          | outbound only, TLS
                                 +--------v---------+
                                 | hosted Supabase  |
                                 +------------------+
```

## 1. Bring it up

```sh
cd infrastructure/compose
cp .env.example .env                                   # placeholders only: owner, version, domain, Supabase URL
# secrets: see secrets/README.md (three files, owner uid 65532, mode 0400)
install -d -o 65532 -g 65532 -m 0700 state/proxy-data state/proxy-config    # see state/README.md
docker compose --env-file .env up -d --wait
```

`up --wait` returns when every service is healthy. The proxy waits for the web app and the API (`depends_on` with `service_healthy`); the API's health check is its readiness (`/api/v1/ready`, the database answers); the worker's is its `/healthz`.

**Migrations are never run by this stack.** They are a gated pipeline step (`supabase db push`, E12). Apply them before starting a new version.

## 2. TLS: two modes (decision W)

| Mode                                  | File                | When                                                                                                                                                                                                                                                |
| ------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public domain, automatic certificates | `Caddyfile.public`  | Agents reach the server over the internet. Needs a DNS record for `SMD_DOMAIN` and ports 80 and 443 reachable. Certificates are requested and renewed by Caddy and kept in `state/proxy-data`.                                                      |
| Private network                       | `Caddyfile.private` | A LAN or closed network. Either `tls internal` (Caddy's own authority; export its root with `docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt .` and give every agent `AGENT_CA_FILE`) or your own certificate files in `certs/`. |

Select the file with `SMD_CADDYFILE` in `.env`. One host name serves everything, so the browser and the API share an origin and no CORS is needed in production.

**Certificate renewal.** Public mode renews automatically about 30 days before expiry; nothing to do except keep `state/proxy-data` and ports 80 and 443 available, and watch `docker compose logs proxy` for renewal errors. Private mode with your own files: replace `certs/server.crt` and `certs/server.key` and `docker compose restart proxy`. With `tls internal` the site certificate is renewed automatically; the authority's root is valid for years, and replacing it means redistributing the root to every agent (plan it like a credential rotation).

## 3. What each service gets

| Rule                                                         | How                                                                                                                                                         |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only the proxy publishes ports                               | `check-compose.mjs` fails otherwise                                                                                                                         |
| Non-root, read-only root, no capabilities, no-new-privileges | `x-hardening` in `compose.yml`; the proxy binds 80 and 443 through the namespaced sysctl `net.ipv4.ip_unprivileged_port_start=0`, so it needs no capability |
| Limits and rotation                                          | CPU, memory and PID limits per service; `json-file` logs, 10 MB times 5 files                                                                               |
| Restart                                                      | `unless-stopped`                                                                                                                                            |
| Images pinned                                                | `ghcr.io/<owner>/smd-*:<version>` (never `latest`); the proxy by digest                                                                                     |
| Secrets                                                      | Docker secrets read through `*_FILE` variables; never in the environment                                                                                    |

`node infrastructure/scripts/check-compose.mjs` reads the **resolved** configuration (`docker compose config --format json`) and enforces these rules; CI runs it.

## 4. Environment variables (E10-10)

| Variable                                                    | Service                  | Purpose                                                            | Secret       |
| ----------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------ | ------------ |
| `SMD_IMAGE_OWNER`, `SMD_VERSION`                            | compose                  | Which images to run                                                | no           |
| `SMD_DOMAIN`                                                | compose, web, api, proxy | The one host name                                                  | no           |
| `SMD_CADDYFILE`                                             | proxy                    | Public or private TLS mode                                         | no           |
| `SMD_NODE_ENV`                                              | api, worker              | `production` (default); only the CI smoke test uses another value  | no           |
| `SUPABASE_URL`                                              | api                      | Project URL (token issuer)                                         | no           |
| `DATABASE_URL_FILE`                                         | api                      | File with the `smd_api` pooler connection string                   | **the file** |
| `SUPABASE_JWT_SECRET_FILE`                                  | api                      | File with the legacy JWT secret (only for a shared-secret project) | **the file** |
| `DATABASE_CA_FILE`                                          | api, worker              | Extra CA for the pooler's certificate (optional)                   | no           |
| `WEB_ORIGINS`, `TRUSTED_PROXIES`                            | api                      | The site's origin and the proxy network, set by `compose.yml`      | no           |
| `WORKER_DATABASE_URL_FILE`                                  | worker                   | File with the `smd_worker` pooler connection string                | **the file** |
| `NEXT_PUBLIC_API_BASE_URL`                                  | web                      | Public API address (set from `SMD_DOMAIN`)                         | no           |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | web                      | Sign-in settings; **public values**                                | no           |
| `CSP_MODE`                                                  | web                      | `report-only` (default) or `enforce`                               | no           |

The `NAME_FILE` convention: the plain `NAME` still works; setting both is an error; the path must be absolute; an empty or unreadable file stops the service at start with a message that names the variable and never shows a value. The production safety checks of the services stay: they refuse the repository's development database passwords, a loopback database and plain HTTP in production. Mapping these to GitHub Environments is finalized with E12.

## 5. Local development profile

`compose.dev.yml` builds the three images from the source tree for a local run (`docker compose -f compose.yml -f compose.dev.yml --env-file .env up --build`, with `SMD_DOMAIN=localhost`, `SMD_CADDYFILE=./Caddyfile.private`, `SMD_NODE_ENV=development`). It is not for production.

## 6. The smoke test (E10-11)

`node infrastructure/scripts/smoke-test.mjs` proves the whole path, over HTTPS, against a running stack: the API is ready; an administrator (a test token signed with a test-only secret) issues an enrollment token; a **real agent** enrolls (the token travels as a file) and runs for 40 seconds; the API lists the machine and returns its latest metrics; the alert rules answer. It stops at the first broken step with a message naming it and removes its temporary agent state. The CI job `smoke` brings up a local database, the three real images behind the real proxy (with `compose.smoke.yml`: the API and worker use the host network **for this test only**, because the pool refuses a non-TLS remote database and the local one has no TLS) and runs it, always tearing down.

## 7. Not covered

Running two copies of the stack or a high-availability layout, a managed secret store, log shipping, and a hosting provider (decision K defers it).
