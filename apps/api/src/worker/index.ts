// Entry point of the analytics worker (E9-4): `node dist/worker/index.js`. A second entry point of apps/api, not a
// new app. It evaluates every 15 seconds while it holds the lease, reports health on its own port and releases the
// lease on SIGTERM/SIGINT.
import { buildPoolConfig } from '../db/config.js';
import { readCa } from '../db/connect.js';
import { createDatabase } from '../db/database.js';
import { createLogger } from '../logging/logger.js';
import { runCycle } from './cycle.js';
import { loadWorkerEnv } from './env.js';
import { newHealthState, startHealthServer } from './health.js';
import { createLease } from './lease.js';
import { startScheduler } from './scheduler.js';

const env = loadWorkerEnv();
const logger = createLogger({ level: env.LOG_LEVEL, service: 'smd-worker' });
const db = createDatabase(
  buildPoolConfig({
    url: env.WORKER_DATABASE_URL,
    nodeEnv: env.NODE_ENV,
    poolMax: env.WORKER_DATABASE_POOL_MAX,
    caPem: readCa(env.DATABASE_CA_FILE),
    role: 'smd_worker',
  }),
);
const lease = createLease(db);
const health = newHealthState(Date.now());
const healthServer = await startHealthServer(health, env.WORKER_HEALTH_PORT);
logger.info(
  { health_port: healthServer.port, holder: lease.holder },
  'Worker started',
);

const scheduler = startScheduler({
  logger,
  run: async () => {
    try {
      const result = await runCycle({ db, lease, logger });
      health.lastCycleAt = Date.now();
      health.lastStatus = result.status;
      health.databaseOk = true;
    } catch (error) {
      health.lastStatus = 'failed';
      health.databaseOk = false;
      throw error;
    }
  },
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Worker stopping');
  await scheduler.stop();
  await lease.release();
  await healthServer.close();
  await db.close();
  logger.info({}, 'Worker stopped');
}
process.on(
  'SIGTERM',
  () => void shutdown('SIGTERM').then(() => process.exit(0)),
);
process.on('SIGINT', () => void shutdown('SIGINT').then(() => process.exit(0)));
