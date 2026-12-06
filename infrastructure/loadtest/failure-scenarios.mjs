// Failure and recovery scenarios against the local full stack (E11-5, decision X). While simulated agents (with retry)
// send traffic, one component is taken down and brought back, then the outcome is judged: no sample lost, no failure
// that was not transient, the API ready again. Stack and database are the caller's; never aim it at production.
//
//   node infrastructure/loadtest/failure-scenarios.mjs <scenario> [--outage-seconds 30] [--start-after-seconds 30]
//        [--agents 20] [--seed 1] [--compose-dir infrastructure/compose] [--db-container <name>] [--report <file>]
//
// Scenarios: api-down, proxy-restart, worker-kill, db-down. Settings of the simulator come from the SIM_* environment
// (see docs/testing/load-and-soak.md). Needs Docker and the stack up.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { clearTimeout, setTimeout as later } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { judgeRecovery, scenarioPlan } from './failure-lib.mjs';
import { formatReport, parseSettings } from './lib.mjs';
import { simulate } from './simulate.mjs';

function option(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
}

function docker(plan, composeDir, args) {
  const full = plan.compose
    ? [
        'compose',
        '-f',
        'compose.yml',
        '-f',
        'compose.smoke.yml',
        '--env-file',
        '.env',
        ...args,
      ]
    : args;
  const result = spawnSync('docker', full, {
    cwd: plan.compose ? composeDir : undefined,
    encoding: 'utf8',
  });
  if (result.status !== 0)
    throw new Error(
      `docker ${full.join(' ')} failed: ${(result.stderr || result.error?.message || '').slice(-300)}`,
    );
}

async function ready(baseUrl, ca, attempts) {
  const { default: https } = await import('node:https');
  const { default: http } = await import('node:http');
  const lib = baseUrl.startsWith('https://') ? https : http;
  for (let i = 0; i < attempts; i += 1) {
    const ok = await new Promise((done) => {
      const req = lib.get(
        new URL('/api/v1/ready', baseUrl),
        { ca, timeout: 5000 },
        (res) => {
          res.resume();
          done(res.statusCode === 200);
        },
      );
      req.on('error', () => done(false));
      req.on('timeout', () => req.destroy());
    });
    if (ok) return true;
    await sleep(2000);
  }
  return false;
}

async function main() {
  const argv = process.argv.slice(2);
  const name = argv[0];
  if (!name || name.startsWith('--'))
    throw new Error(
      'usage: failure-scenarios.mjs <api-down|proxy-restart|worker-kill|db-down> [options]',
    );
  const outageSeconds = Number(option(argv, '--outage-seconds', '30'));
  const startAfterSeconds = Number(option(argv, '--start-after-seconds', '30'));
  const plan = scenarioPlan(name, {
    startAfterSeconds,
    outageSeconds,
    dbContainer: option(argv, '--db-container'),
  });
  const composeDir = resolve(
    option(argv, '--compose-dir', 'infrastructure/compose'),
  );
  const seconds = Math.max(plan.minimumRunSeconds, 60);
  const settings = parseSettings(
    [
      '--agents',
      option(argv, '--agents', '20'),
      '--seconds',
      String(seconds),
      '--seed',
      option(argv, '--seed', '1'),
      '--tolerate-transient',
    ],
    process.env,
  );
  const ca = settings.caFile ? readFileSync(settings.caFile) : undefined;
  process.stdout.write(`[failure] ${plan.name}: ${plan.description}\n`);

  let started = 0;
  const timers = [];
  const schedule = () => {
    started = Date.now();
    for (const action of plan.actions) {
      timers.push(
        later(() => {
          try {
            process.stdout.write(
              `[failure] t+${action.atSeconds}s: docker ${action.verb} ${plan.target}\n`,
            );
            docker(plan, composeDir, action.args);
          } catch (error) {
            process.stderr.write(`[failure] ${error.message}\n`);
          }
        }, action.atSeconds * 1000),
      );
    }
  };
  // The simulator enrolls first (paced), then traffic starts; the timeline begins when enrollment is done.
  const report = await simulate(settings, (message) => {
    process.stdout.write(`[sim] ${message}\n`);
    if (message.endsWith('agents enrolled')) schedule();
  });
  for (const t of timers) clearTimeout(t);
  process.stdout.write(
    `[failure] traffic finished after ${Math.round((Date.now() - started) / 1000)} s\n`,
  );
  const readyAfter = await ready(settings.baseUrl, ca, 30);
  const problems = judgeRecovery(report, { readyAfter });
  process.stdout.write(`${formatReport(report)}\n`);
  if (option(argv, '--report'))
    writeFileSync(
      option(argv, '--report'),
      `${JSON.stringify({ scenario: plan.name, problems, report }, null, 2)}\n`,
    );
  if (problems.length > 0) {
    process.stderr.write(
      `[failure] ${plan.name}: NOT recovered cleanly:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `[failure] ${plan.name}: recovered cleanly (all samples delivered, no unexpected failure, API ready)\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`failure-scenarios: ${error.message}\n`);
    process.exit(2);
  });
}
