import { networkInterfaces } from 'node:os';
import { loadAgentConfigOrExit } from './config/agent-config.js';
import { loadEnv, loadLogEnv } from './config/env.js';
import { resolveInterfaceOverride } from './config/interface-override.js';
import { buildDiagnostics } from './diagnostics.js';
import { installShutdownHandlers } from './lifecycle/signals.js';
import { startAgent } from './lifecycle/start.js';
import { createAgentLogger } from './logging/index.js';
import { PrimaryIpWatcher, detectPrimaryIp } from './network/primary-ip.js';
import { createPrimaryIpSources } from './network/sources.js';
import { startCollection } from './collection.js';
import { CredentialHolder } from './credentials/holder.js';
import { createCredentialStore } from './credentials/select.js';
import { CredentialStoreError } from './credentials/types.js';
import {
  ENROLL_USAGE,
  parseEnrollArgs,
  readEnrollmentToken,
  runEnroll,
} from './enrollment/index.js';
import { TransportClient, loadTrustedCertificates } from './transport/index.js';
import { AGENT_VERSION } from './version.js';
import { runSmoke } from './smoke.js';

const USAGE =
  'usage: agent [diagnostics | smoke [seconds] | enroll [--token-file PATH | --token-stdin] [--replace]]';
const DEFAULT_SMOKE_SECONDS = 60;

/**
 * Starts the agent, prints the read-only diagnostics report with `diagnostics`, or runs the collectors for a
 * fixed time and checks them with `smoke`. Exits with code 1 and a clear message on an unsupported Node.js
 * version, platform or configuration (and, for `smoke`, on a failed check).
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const command = argv[0];
  const seconds =
    command === 'smoke' && argv[1] !== undefined
      ? Number(argv[1])
      : DEFAULT_SMOKE_SECONDS;
  const knownCommand =
    command === undefined ||
    command === 'diagnostics' ||
    command === 'smoke' ||
    command === 'enroll';
  if (
    !knownCommand ||
    (command === 'smoke' &&
      !(Number.isInteger(seconds) && seconds >= 5 && seconds <= 600))
  ) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const diagnosticsOnly = command === 'diagnostics';

  // `diagnostics` and `smoke` never write a log file and need no API URL.
  const { logger, capBytes } = createAgentLogger(loadLogEnv(), {
    fileLogging: command === undefined,
  });

  let agent;
  try {
    agent = startAgent({ logger });
  } catch (error) {
    logger.log(
      'error',
      'lifecycle',
      error instanceof Error ? error.message : 'Agent failed to start',
    );
    process.exit(1);
  }

  // Registered first so it runs last (stop hooks run in reverse): the final log lines still get written. The
  // signal handlers are installed before anything is started, so an early SIGINT or SIGTERM still stops the
  // helper processes (PowerShell host, nvidia-smi) cleanly.
  agent.onStop(() => logger.close());
  installShutdownHandlers(agent, logger);

  // Defaults, then the optional config file, then the environment; exits non-zero on any invalid value.
  const { config, fileLoaded } = loadAgentConfigOrExit();

  const interfaceName = resolveInterfaceOverride(
    config.network_interface_override,
    networkInterfaces(),
    (message) => logger.log('warn', 'config', message),
  );
  const primaryIpSources = createPrimaryIpSources(agent.adapter.platform, {
    host: agent.adapter.powershell,
    overrideInterface: interfaceName,
  });

  if (diagnosticsOnly) {
    const detected = await detectPrimaryIp(primaryIpSources);
    const report = await buildDiagnostics({
      agent,
      config,
      configFileLoaded: fileLoaded,
      primaryIp: detected.ok
        ? {
            status: 'detected',
            ipv4: detected.ipv4,
            interface: detected.interface,
          }
        : { status: 'not_detected', reason: detected.reason },
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    // Stops the PowerShell host (Windows), which would otherwise keep the process alive.
    await agent.stop();
    return;
  }

  if (command === 'enroll') {
    const parsed = parseEnrollArgs(argv.slice(1));
    if (!parsed.ok) {
      process.stderr.write(`${parsed.message}\n${ENROLL_USAGE}\n`);
      await agent.stop();
      process.exit(2);
    }
    const env = loadEnv();
    const store = createCredentialStore(process.platform, process.env);
    const trusted = loadTrustedCertificates({ caFile: env.AGENT_CA_FILE });
    const client = new TransportClient({
      serverUrl: env.API_BASE_URL,
      // Enrollment sends no credential: the one-time token travels in the body.
      credentials: { get: () => null },
      ca: trusted.certificates,
      agentVersion: AGENT_VERSION,
    });
    const detect = async () => {
      const found = await detectPrimaryIp(primaryIpSources);
      return found.ok
        ? { ok: true as const, ipv4: found.ipv4 }
        : { ok: false as const, reason: found.reason };
    };
    const code = await runEnroll({
      poster: client,
      store,
      readToken: () =>
        readEnrollmentToken(parsed.source, {
          terminal: process.stdin as unknown as Parameters<
            typeof readEnrollmentToken
          >[1]['terminal'],
          stdin: process.stdin,
          write: (text) => void process.stderr.write(text),
        }),
      detectIp: detect,
      agentVersion: AGENT_VERSION,
      osFamily: process.platform === 'win32' ? 'windows' : 'linux',
      replace: parsed.replace,
      out: (line) => void process.stdout.write(`${line}\n`),
    });
    client.close();
    await agent.stop();
    process.exit(code);
  }

  if (command === 'smoke') {
    // Address detection is reported as a status only (the address itself is not printed).
    const detected = await detectPrimaryIp(primaryIpSources);
    const report = await runSmoke({ agent, logger, config, seconds });
    process.stdout.write(
      `${JSON.stringify(
        {
          ...report,
          primary_ipv4: detected.ok ? 'detected' : detected.reason,
        },
        null,
        2,
      )}\n`,
    );
    process.exit(report.passed ? 0 : 1);
  }

  // Fails fast (exit code 1) if the environment is invalid.
  const env = loadEnv();
  logger.log('info', 'config', 'Agent configuration ready', {
    intervals_s: config.intervals_s,
    top_n: config.top_n,
    networkInterfaceOverride: interfaceName,
    logLevel: env.LOG_LEVEL,
    logCapBytes: capBytes,
  });

  // Collection starts only for an enrolled agent: the credential comes from the protection of this host, or the
  // agent refuses to run (it never falls back to a place others can read).
  const credentialStore = createCredentialStore(process.platform, process.env);
  let storedCredential;
  try {
    storedCredential = await credentialStore.readCurrent();
  } catch (error) {
    logger.log(
      'error',
      'credentials',
      error instanceof CredentialStoreError
        ? error.message
        : 'The credential store could not be read',
    );
    process.exit(1);
  }
  if (storedCredential === null) {
    logger.log(
      'error',
      'credentials',
      'This agent is not enrolled: run "agent enroll" with a token from an admin',
    );
    process.exit(3);
  }
  // The delivery and heartbeat loops use this holder (E7 wires them); the credential itself is never logged.
  const credentials = new CredentialHolder(storedCredential);
  logger.log('info', 'credentials', 'Credential loaded', {
    store: credentialStore.kind,
    agent_id: storedCredential.agentId,
  });
  void credentials;

  // One task per collector group; finished samples go to the queue in E5. Until then they are only counted
  // in the debug log.
  startCollection({
    agent,
    logger,
    getConfig: () => config,
    emit: (output) =>
      logger.log('debug', 'collector', 'Sample assembled', {
        kind: output.kind,
      }),
  });

  // Re-checks the primary IPv4 every heartbeat interval and keeps the process alive; the heartbeat loop (E5)
  // takes over both. A change is logged here; the API-side handling of a new address is E5/E6.
  const watcher = new PrimaryIpWatcher(primaryIpSources, logger);
  let checking = false;
  const checkIp = async (): Promise<void> => {
    // One check at a time (the Windows route query can be slow); a failure is logged, never thrown.
    if (checking) return;
    checking = true;
    try {
      await watcher.check();
    } catch (error) {
      logger.log('warn', 'network', 'Primary IPv4 check failed', {
        error: error instanceof Error ? error.message : 'unknown error',
      });
    } finally {
      checking = false;
    }
  };
  await checkIp();
  const keepAlive = setInterval(
    () => void checkIp(),
    config.intervals_s.heartbeat * 1000,
  );
  agent.onStop(() => clearInterval(keepAlive));
}
