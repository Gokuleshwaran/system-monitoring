// The simulator against an in-process fake API that validates every body with the real contract schemas (E11-3).
// It proves the simulator's wire format, its counting and its failure injection; it does not prove the real API.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import { simulate } from './simulate.mjs';
import { parseSettings } from './lib.mjs';

const contracts = await import('../../packages/api-contracts/dist/index.js');

function startFakeApi() {
  const seen = new Map();
  const stats = {
    enrolled: 0,
    tokens: 0,
    badAuth: 0,
    invalidBodies: 0,
    accepted: { fast: 0, slow: 0, devices: 0 },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        return send(400, { error: 'json' });
      }
      const path = req.url ?? '';
      if (path.endsWith('/admin/enrollment-tokens')) {
        stats.tokens += 1;
        return send(201, { token: `smdt_${'a'.repeat(43)}` });
      }
      if (path.endsWith('/agent/enroll')) {
        if (!contracts.enrollRequestSchema.safeParse(body).success) {
          stats.invalidBodies += 1;
          return send(400, { error: 'enroll' });
        }
        stats.enrolled += 1;
        return send(201, {
          agent_id: randomUUID(),
          credential: `smdc_${'b'.repeat(43)}`,
          config_version: 0,
        });
      }
      if (
        !req.headers['authorization']?.startsWith('Bearer smdc_') ||
        !req.headers['x-agent-id']
      ) {
        stats.badAuth += 1;
        return send(401, { error: 'auth' });
      }
      const schemas = {
        '/agent/metrics': contracts.metricsBatchSchema,
        '/agent/heartbeat': contracts.heartbeatRequestSchema,
        '/agent/processes/top': contracts.topProcessesRequestSchema,
        '/agent/processes/inventory': contracts.processInventoryRequestSchema,
      };
      const key = Object.keys(schemas).find((k) => path.endsWith(k));
      const parsed = key ? schemas[key].safeParse(body) : undefined;
      if (!parsed?.success) {
        stats.invalidBodies += 1;
        return send(400, { error: 'validation_failed' });
      }
      if (key === '/agent/metrics') {
        const id = parsed.data.batch_id;
        const again = seen.has(id);
        const counts = {
          fast: parsed.data.fast.length,
          slow: parsed.data.slow.length,
          devices: parsed.data.devices.length,
        };
        if (!again) {
          seen.set(id, counts);
          for (const k of Object.keys(counts)) stats.accepted[k] += counts[k];
        }
        const c = seen.get(id);
        return send(200, {
          batch_id: id,
          already_accepted: again,
          accepted: c,
          duplicate_samples: 0,
          server_time: new Date().toISOString(),
        });
      }
      if (key === '/agent/processes/top') {
        return send(200, {
          batch_id: parsed.data.batch_id,
          already_accepted: false,
          accepted: parsed.data.snapshots.length,
          duplicate_samples: 0,
          server_time: new Date().toISOString(),
        });
      }
      return send(200, { ok: true });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        stats,
        url: `http://127.0.0.1:${server.address().port}`,
      }),
    ),
  );
}

describe('simulate against a fake API', () => {
  it(
    'enrolls, sends every kind, injects failures and counts them apart from real failures',
    { timeout: 120_000 },
    async () => {
      const { server, stats, url } = await startFakeApi();
      try {
        const settings = parseSettings(
          [
            '--agents',
            '3',
            '--seconds',
            '15',
            '--seed',
            '9',
            '--enroll-per-second',
            '100',
            '--duplicate-rate',
            '1',
            '--bad-batch-rate',
            '1',
            '--outage-agent-share',
            '0.34',
            '--outage-start-seconds',
            '0',
            '--outage-seconds',
            '5',
          ],
          {
            SIM_BASE_URL: url,
            SIM_JWT_SECRET: 'test-only',
            SIM_SUPABASE_URL: 'https://abcdefgh.supabase.co',
            SIM_ADMIN_USER_ID: 'a0000000-0000-4000-8000-000000000001',
          },
        );
        const report = await simulate(settings);
        assert.equal(
          report.unexpected_failures,
          0,
          JSON.stringify(report.endpoints),
        );
        assert.equal(report.endpoints.enroll.ok, 3);
        assert.equal(stats.enrolled, 3);
        assert.ok(report.endpoints.heartbeat.ok >= 3);
        assert.ok(report.endpoints.top.ok >= 3);
        assert.ok(report.endpoints.inventory.ok >= 3);
        // Duplicates were sent on purpose and the server answered "already accepted" for each.
        assert.ok(report.injected.duplicates > 0);
        assert.equal(
          report.endpoints.metrics.already_accepted,
          report.injected.duplicates,
        );
        // Bad batches were rejected on purpose, counted as expected, never as failures.
        assert.ok(report.injected.badBatches > 0);
        assert.equal(
          report.endpoints.metrics.expected_rejected,
          report.injected.badBatches,
        );
        // The outage agent kept its windows and delivered them later: nothing was lost, so what the server accepted is what was sent once.
        assert.ok(report.injected.outageBatches > 0);
        assert.equal(report.samples.accepted.fast, stats.accepted.fast);
        assert.equal(
          report.samples.sent.fast,
          report.samples.accepted.fast + 0,
        );
        assert.equal(stats.badAuth, 0);
      } finally {
        server.close();
      }
    },
  );
});
