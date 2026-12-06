// Checks the Compose stack against the rules of decision W (E10-9). It reads the resolved configuration
// (`docker compose config --format json`), so it judges what Docker will really run, not the YAML as written.
//
//   node infrastructure/scripts/check-compose.mjs [composeDir]     (runs `docker compose config` itself)
//
// The rules: only the proxy publishes ports; every service has a read-only root file system, drops all capabilities
// and sets no-new-privileges; no service is privileged, shares the host's PID or IPC namespace, mounts the Docker
// socket or a host path; images are pinned (a version and, for third-party images, a digest; never `latest`); and
// secrets are Docker secrets, not environment values.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SECRET_NAME =
  /(SECRET|PASSWORD|TOKEN|DATABASE_URL|PRIVATE_KEY|SERVICE_ROLE)/i;
// A name that ends in _FILE holds a path, not a value; a PUBLIC key is not a secret.
const NOT_A_SECRET = /(_FILE|ANON_KEY)$/;

/** Returns the violations (empty means the stack follows the rules). */
export function checkCompose(config) {
  const problems = [];
  const services = config.services ?? {};
  for (const [name, service] of Object.entries(services)) {
    const where = `service ${name}`;
    if (name !== 'proxy' && (service.ports ?? []).length > 0) {
      problems.push(`${where} publishes ports (only the proxy may)`);
    }
    if (service.privileged) problems.push(`${where} is privileged`);
    if (service.pid === 'host' || service.ipc === 'host')
      problems.push(`${where} shares a host namespace`);
    if (service.network_mode === 'host')
      problems.push(`${where} uses the host network`);
    if (service.read_only !== true)
      problems.push(`${where} does not have a read-only root file system`);
    if (
      !(service.cap_drop ?? [])
        .map((c) => String(c).toUpperCase())
        .includes('ALL')
    ) {
      problems.push(`${where} does not drop all capabilities`);
    }
    if ((service.cap_add ?? []).length > 0)
      problems.push(
        `${where} adds capabilities: ${service.cap_add.join(', ')}`,
      );
    if (
      !(service.security_opt ?? []).some((o) =>
        /^no-new-privileges(:true|=true)?$/.test(o),
      )
    ) {
      problems.push(`${where} does not set no-new-privileges`);
    }
    for (const volume of service.volumes ?? []) {
      const source = String(volume.source ?? '');
      if (volume.type === 'bind' && /docker\.sock/.test(source))
        problems.push(`${where} mounts the Docker socket`);
      if (volume.type === 'bind' && !volume.read_only && name !== 'proxy') {
        problems.push(`${where} has a writable host mount: ${source}`);
      }
      if (volume.type === 'bind' && source === '/')
        problems.push(`${where} mounts the host root`);
    }
    const image = String(service.image ?? '');
    if (image === '') problems.push(`${where} has no image`);
    else if (
      /:latest$/.test(image) ||
      !/[:@]/.test(image.split('/').pop() ?? '')
    ) {
      problems.push(`${where} uses an unpinned image: ${image}`);
    } else if (
      !image.startsWith('ghcr.io/') &&
      !image.includes('@sha256:') &&
      !image.startsWith('smd-')
    ) {
      problems.push(
        `${where} uses a third-party image without a digest: ${image}`,
      );
    }
    for (const key of Object.keys(service.environment ?? {})) {
      if (SECRET_NAME.test(key) && !NOT_A_SECRET.test(key)) {
        problems.push(
          `${where} passes a secret-looking value in the environment: ${key} (use a Docker secret and ${key}_FILE)`,
        );
      }
    }
    if (service.healthcheck === undefined && name === 'proxy')
      problems.push(`${where} has no health check`);
  }
  return problems;
}

function main() {
  const dir = resolve(process.argv[2] ?? 'infrastructure/compose');
  const env = {
    ...process.env,
    SMD_IMAGE_OWNER: 'owner',
    SMD_VERSION: '0.0.0',
    SMD_DOMAIN: 'monitoring.example.test',
    SUPABASE_URL: 'https://abcdefgh.supabase.co',
  };
  const out = execFileSync(
    'docker',
    ['compose', '-f', 'compose.yml', 'config', '--format', 'json'],
    {
      cwd: dir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const problems = checkCompose(JSON.parse(out));
  if (problems.length > 0) {
    process.stderr.write(
      `The Compose stack breaks the rules:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
    );
    process.exit(1);
  }
  process.stdout.write('The Compose stack follows the rules.\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
