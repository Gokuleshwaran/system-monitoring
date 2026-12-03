// Proves that the database test suite catches regressions (SMD-21, AC4).
//
// For each "mutation" (a deliberately removed constraint, index or policy) it:
//   1. applies the mutation to the LOCAL Supabase database,
//   2. runs `supabase test db` and requires at least one failing test,
//   3. restores the database with `supabase db reset`.
// It first requires the unmodified suite to pass, and finishes by requiring it to pass again.
// It only ever touches the local Docker database (container supabase_db_<project_id>); it never runs
// `db reset --remote` and needs no credentials. Requires Docker and a running local stack:
//   pnpm exec supabase start -x gotrue,realtime,storage-api,imgproxy,kong,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor
//
// Usage: node infrastructure/scripts/db-mutation-check.mjs [rootDir]
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const config = readFileSync(join(root, 'supabase', 'config.jsonc'), 'utf8');
const projectId = /"project_id"\s*:\s*"([^"]+)"/.exec(config)?.[1];
if (!projectId) {
  console.error('Cannot read project_id from supabase/config.jsonc');
  process.exit(2);
}
const container = `supabase_db_${projectId}`;

const MUTATIONS = [
  {
    name: 'one active agent per IP (unique index removed)',
    sql: 'drop index app.agent_ip_history_one_active_agent_per_ip;',
  },
  {
    name: 'duplicate samples (sample primary key removed)',
    sql: 'alter table app.metric_samples_fast drop constraint metric_samples_fast_pkey;',
  },
  {
    name: 'machine key validation (IPv4 host check removed)',
    sql: 'alter table app.machines drop constraint machines_ip_is_ipv4_host;',
  },
  {
    name: 'one open alert per machine and rule (unique index removed)',
    sql: 'drop index app.alerts_one_open_per_machine_rule;',
  },
  {
    name: 'viewer read access (machines read policy removed)',
    sql: 'drop policy machines_member_read on app.machines;',
  },
  {
    name: 'append-only audit log (trigger removed)',
    sql: 'drop trigger audit_log_block_update_delete on app.audit_log;',
  },
  {
    name: 'closed-alert retention range (check removed)',
    sql: 'alter table app.retention_settings drop constraint retention_settings_closed_alert_days_range;',
  },
  {
    name: 'closed-alert purge schedule (job unscheduled)',
    sql: "select cron.unschedule('smd-purge-closed-alerts');",
  },
];

function pnpm(args) {
  // The arguments are fixed constants from this file (never user input), so a single command string is safe.
  return spawnSync(`pnpm exec supabase ${args.join(' ')}`, {
    cwd: root,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function suite() {
  const result = pnpm(['test', 'db']);
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const failed = [...output.matchAll(/# Failed test (\d+)/g)].length;
  return { passed: result.status === 0, failed };
}

function mutate(sql) {
  return spawnSync(
    'docker',
    [
      'exec',
      container,
      'psql',
      '-U',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    {
      encoding: 'utf8',
    },
  );
}

console.log('Baseline: the unmodified suite must pass.');
if (!suite().passed) {
  console.error(
    'The unmodified suite fails. Fix it before running the mutation check.',
  );
  process.exit(1);
}

let undetected = 0;
for (const mutation of MUTATIONS) {
  const applied = mutate(mutation.sql);
  if (applied.status !== 0) {
    console.error(
      `  ? ${mutation.name}: could not apply the mutation (${(applied.stderr ?? '').trim().split('\n')[0]})`,
    );
    undetected += 1;
  } else {
    const { passed, failed } = suite();
    if (passed) {
      console.error(`  NOT DETECTED: ${mutation.name}`);
      undetected += 1;
    } else {
      console.log(
        `  detected (${failed} failing test${failed === 1 ? '' : 's'}): ${mutation.name}`,
      );
    }
  }
  const restored = pnpm(['db', 'reset']);
  if (restored.status !== 0) {
    console.error('Could not restore the database with `supabase db reset`.');
    process.exit(1);
  }
}

console.log('Final: the restored database must pass the suite again.');
if (!suite().passed) {
  console.error('The suite fails after the database was restored.');
  process.exit(1);
}

if (undetected > 0) {
  console.error(
    `${undetected} mutation(s) were not detected by the test suite.`,
  );
  process.exit(1);
}
console.log(
  `All ${MUTATIONS.length} mutations were detected by the test suite.`,
);
