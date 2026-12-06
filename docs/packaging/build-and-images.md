# Build, agent archive and images (E10-2, E10-7, E10-8)

How the deployable artifacts are made, as decided in `docs/packaging/design.md` (decision W). Nothing here deploys, signs or uploads.

## 1. Building the apps

| Command                               | Result                                                                                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm build`                          | Builds the workspace packages, then `apps/api` and `apps/agent` (`tsc -p tsconfig.build.json` to `dist`, tests excluded) and the web app (`next build`, standalone output). |
| `pnpm --filter @smd/api start`        | `node dist/index.js` (the API).                                                                                                                                             |
| `pnpm --filter @smd/api start:worker` | `node dist/worker/index.js` (the evaluation worker).                                                                                                                        |
| `pnpm --filter @smd/agent start`      | `node dist/index.js` (the agent).                                                                                                                                           |

Production dependencies are collected with `pnpm deploy --prod` (the images) or by the archive script (the agent). No bundler and no new dependency.

## 2. The agent archive (E10-2)

`node infrastructure/packaging/package-agent.mjs --os linux|win32 --arch x64|arm64 [--out DIR]` after `pnpm build`.

| Item         | Detail                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name         | `smd-agent-<version>-linux-x64.tar.gz`, `smd-agent-<version>-windows-x64.zip` (version from `apps/agent/package.json`)                                                                                                                                          |
| Contents     | `runtime/` (only the Node.js executable), `service/` (Windows only: the pinned WinSW wrapper), `app/` (agent build and a flat production `node_modules`), `install/` (scripts), `agent.env.example`, `README.txt`, `VERSION`, `NODE_VERSION`, `MANIFEST.sha256` |
| Runtime      | Pinned in `infrastructure/packaging/node-runtime.json` (version and SHA-256 per OS and architecture, from `nodejs.org/dist/<version>/SHASUMS256.txt`). The download is refused if the hash differs. The agent needs Node 22.15 or newer.                        |
| Verification | `SHA256SUMS.<os>-<arch>` next to the archive (`sha256sum -c`), and `MANIFEST.sha256` inside it, checked by the install script before anything is copied. A GitHub provenance attestation is added by the release job (E12). No Authenticode in release 1.       |
| Content scan | The build fails if the stage holds an environment file, key or certificate, our own source or test files, a value shaped like an SMD token, the Supabase admin key name, a private key or a JSON Web Token.                                                     |
| Local check  | `--dev-no-runtime` builds without the runtime; its name says `-noruntime` and it is never a release.                                                                                                                                                            |

### Install layout

|               | Linux                                                   | Windows                                                           |
| ------------- | ------------------------------------------------------- | ----------------------------------------------------------------- |
| Program       | `/opt/smd-agent/versions/<version>/`, `current` symlink | `%ProgramFiles%\SmdAgent\versions\<version>\`, `current` junction |
| Configuration | `/etc/smd-agent/agent.env` (`0640`, from the template)  | `%ProgramData%\SmdAgent\config\agent.env`                         |
| State         | `/var/lib/smd-agent/queue`, `.../credentials` (`0700`)  | `%ProgramData%\SmdAgent\queue`, `...\credentials`                 |
| Logs          | `/var/log/smd-agent/`                                   | `%ProgramData%\SmdAgent\logs\`                                    |
| Scripts       | `install/install.sh`, `uninstall.sh`                    | `install\install.ps1`, `uninstall.ps1`                            |

The paths agree with the defaults already in the agent (queue and credential directories). Install verifies the manifest, copies the version, switches `current` atomically (an upgrade is installing the next version; a rollback is pointing `current` back), creates the directories and the config template, and on Linux creates the `smd-agent` service user when run as root. It **does not start a service and does not enroll**: `install-service` does both (`docs/packaging/native-services.md`). A second install of the same version is refused without `--force` / `-Force`. Uninstall keeps the configuration, queue and credential unless `--purge` / `-Purge`, and refuses while the service is running. The Windows scripts are unsigned, so they are run with `-ExecutionPolicy Bypass` (documented in `README.txt`).

## 3. Images (E10-7, E10-8)

| Image  | Build                                                                                     |
| ------ | ----------------------------------------------------------------------------------------- |
| API    | `docker build -f infrastructure/docker/node-service.Dockerfile --target api -t smd-api .` |
| Worker | `... --target worker -t smd-worker .`                                                     |
| Web    | `docker build -f infrastructure/docker/web.Dockerfile -t smd-web .`                       |

- **Multi-stage.** The build stage (`node:22.23.5-bookworm-slim`, pinned by digest) has pnpm and the workspace; the runtime stage is **distroless Node 22, non-root (uid 65532)**, production dependencies only, no secret, a Node-script health check (`infrastructure/docker/healthcheck.mjs`, no shell or curl in the image).
- **Configuration at start, never in the image.** API: `SUPABASE_URL`, `DATABASE_URL` and the rest of `apps/api/.env.example`. Worker: `WORKER_DATABASE_URL`. Web: `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (read **when the container starts**, so one image serves every environment) and `CSP_MODE`.
- **Hardening that CI checks:** non-root, a Node 22.15+ runtime, no secret-like variable baked in, a missing configuration exits 1 naming the variable, and the API and worker start with `--read-only --cap-drop ALL --security-opt no-new-privileges`.
- **Tags** (applied by the release job, E12): the commit SHA and the semantic version, never `latest` in production. Labels carry the version and revision (`--build-arg VERSION=… REVISION=…`).
- **Refreshing the pinned digests:** look up the new digest of the tag (`node:22.<minor>-bookworm-slim`, `gcr.io/distroless/nodejs22-debian12:nonroot`), change the two `ARG` defaults in both Dockerfiles together and `node-runtime.json` when the Node version changes, and let CI rebuild. Scanning (Trivy), the SBOM and the attestation are wired by E12.

### Web security headers and CSP

`next.config.ts` sets `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy` and `Permissions-Policy`, and removes `X-Powered-By`; HSTS belongs to the TLS proxy (E10-9). `src/proxy.ts` adds a **Content-Security-Policy with a fresh nonce on every page request**: `default-src 'self'`, scripts and styles by nonce (`strict-dynamic`), `connect-src` limited to the site, the API origin and the Supabase origin (read from the same runtime settings), no framing, no plugins, `upgrade-insecure-requests` in production. Inline `style` attributes are allowed (`style-src-attr`), because a nonce cannot cover them. **It starts report-only** (`CSP_MODE` unset or anything but `enforce`); set `CSP_MODE=enforce` after a release without violations in the browser console.

## 4. What is verified where

| Item                                                                                             | Verified                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Packaging building blocks                                                                        | `node --test infrastructure/packaging` (CI `build` job)            |
| Archive with the pinned runtime, install, uninstall, checksum                                    | CI job `agent-package` on Linux and Windows runners                |
| Images (non-root, runtime version, configuration refusal, read-only start, runtime web settings) | CI job `images`                                                    |
| CSP builder                                                                                      | `apps/web/src/security/csp.test.ts`                                |
| Arm64 archives                                                                                   | Built by the same script; not built or run in CI (no arm64 runner) |
