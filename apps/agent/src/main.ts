import { networkInterfaces } from 'node:os';
import { loadAgentConfigOrExit } from './config/agent-config.js';
import { loadEnv, loadLogEnv } from './config/env.js';
import { resolveInterfaceOverride } from './config/interface-override.js';
import { buildDiagnostics } from './diagnostics.js';
import { installShutdownHandlers } from './lifecycle/signals.js';
import { checkHostViewAtStart } from './lifecycle/host-view-startup.js';
import { startAgent } from './lifecycle/start.js';
import { createAgentLogger } from './logging/index.js';
import { detectPrimaryIp } from './network/primary-ip.js';
import { createPrimaryIpSources } from './network/sources.js';
import { startCollection } from './collection.js';
import type { Collection } from './collection.js';
import { LiveConfig } from './config/live-config.js';
import { RotationManager } from './credentials/rotation.js';
import { resolveQueueDirectory } from './queue/directory.js';
import type { ReliabilityRuntime } from './runtime/reliability.js';
import { createReliabilityRuntime } from './runtime/reliability.js';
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
/** Shorter than the signal handler's 5 s limit, so a clean stop finishes in time and exits 0. */
const RUNTIME_SHUTDOWN_DEADLINE_MS = 3000;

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

  // A container that would report itself instead of the host must not register or send anything (identity rule).
  if (
    process.platform === 'linux' &&
    (command === undefined || command === 'enroll') &&
    !(await checkHostViewAtStart(logger))
  ) {
    process.exit(1);
  }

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
  const credentials = new CredentialHolder(storedCredential);
  logger.log('info', 'credentials', 'Credential loaded', {
    store: credentialStore.kind,
    agent_id: storedCredential.agentId,
  });

  const trusted = loadTrustedCertificates({ caFile: env.AGENT_CA_FILE });
  const client = new TransportClient({
    serverUrl: env.API_BASE_URL,
    credentials,
    ca: trusted.certificates,
    agentVersion: AGENT_VERSION,
  });
  // Rotation sees the undecorated transport for its own registration and watches every other request.
  const rotation = new RotationManager({
    store: credentialStore,
    holder: credentials,
    poster: client,
    logger,
  });
  await rotation.recover();

  // The runtime is created BEFORE collection starts: stop hooks run in reverse, so the collectors stop first and
  // then the queue is drained of in-flight work and closed. Its in-flight deadline is shorter than the signal
  // handler's timeout, so a clean stop exits 0.
  const live = new LiveConfig(config);
  const started: { collection?: Collection } = {};
  let runtime: ReliabilityRuntime;
  try {
    runtime = createReliabilityRuntime({
      queueDir: resolveQueueDirectory(process.platform, env),
      credentials,
      poster: rotation.decorate(client),
      config: live,
      logger,
      agentVersion: AGENT_VERSION,
      detectIp: async () => {
        const found = await detectPrimaryIp(primaryIpSources);
        return found.ok
          ? { ok: true, ipv4: found.ipv4, interface: found.interface }
          : { ok: false, reason: found.reason };
      },
      capabilities: () =>
        started.collection?.assembler.capabilities.heartbeatCapabilities() ?? {
          gpu_status: 'unsupported',
          gpu_vendor: null,
          gpu_count: null,
          gpu_driver_version: null,
          has_load_average: false,
        },
      system: () => started.collection?.assembler.hostInfo,
      agent,
      onRotateRequested: () => void rotation.onRotateRequested(),
      onReEnroll: () =>
        logger.log(
          'error',
          'enrollment',
          'Re-enrollment with a new token is required: run "agent enroll --replace"',
        ),
      onRevoked: () =>
        logger.log(
          'error',
          'credentials',
          'This agent was revoked: sending has stopped and collected data stays queued; an admin must issue a new token and "agent enroll --replace" must be run',
        ),
      shutdownDeadlineMs: RUNTIME_SHUTDOWN_DEADLINE_MS,
    });
  } catch (error) {
    // The queue could not be created or opened (permissions, a second agent holding it, a newer schema).
    logger.log(
      'error',
      'queue',
      error instanceof Error ? error.message : 'The queue could not be opened',
    );
    await agent.stop();
    process.exit(1);
  }

  started.collection = startCollection({
    agent,
    logger,
    getConfig: () => live.get(),
    emit: runtime.sink,
  });
  runtime.start();
}
