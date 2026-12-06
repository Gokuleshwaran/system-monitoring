import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCENARIOS, judgeRecovery, scenarioPlan } from './failure-lib.mjs';

const report = (over = {}) => ({
  unexpected_failures: 0,
  samples: {
    sent: { fast: 100, slow: 40, devices: 10, snapshots: 20 },
    accepted: { fast: 100, slow: 40, devices: 10, snapshots: 20 },
  },
  ...over,
});

describe('scenarioPlan', () => {
  it('stops a compose service and starts it again after the outage', () => {
    const plan = scenarioPlan('api-down', {
      startAfterSeconds: 20,
      outageSeconds: 45,
    });
    assert.equal(plan.target, 'api');
    assert.equal(plan.compose, true);
    assert.deepEqual(
      plan.actions.map((a) => [a.atSeconds, a.verb]),
      [
        [20, 'stop'],
        [65, 'start'],
      ],
    );
    assert.equal(plan.minimumRunSeconds, 95);
  });
  it('kills the worker and leaves the restart to the restart policy', () => {
    const plan = scenarioPlan('worker-kill');
    assert.deepEqual(
      plan.actions.map((a) => a.verb),
      ['kill'],
    );
  });
  it('takes the database container by name and refuses a scenario without it', () => {
    const plan = scenarioPlan('db-down', { dbContainer: 'supabase_db_x' });
    assert.equal(plan.compose, false);
    assert.equal(plan.target, 'supabase_db_x');
    assert.throws(() => scenarioPlan('db-down'), /--db-container/);
  });
  it('refuses an unknown scenario and knows the four', () => {
    assert.throws(() => scenarioPlan('nope'), /unknown scenario/);
    assert.deepEqual(Object.keys(SCENARIOS).sort(), [
      'api-down',
      'db-down',
      'proxy-restart',
      'worker-kill',
    ]);
  });
});

describe('judgeRecovery', () => {
  it('finds nothing wrong when every sample arrived and the API is ready', () => {
    assert.deepEqual(judgeRecovery(report(), { readyAfter: true }), []);
  });
  it('reports lost samples, extra samples, unexpected failures and a stack that did not come back', () => {
    const lost = judgeRecovery(
      report({
        samples: {
          sent: { fast: 100, slow: 40, devices: 10, snapshots: 20 },
          accepted: { fast: 90, slow: 40, devices: 10, snapshots: 20 },
        },
      }),
      { readyAfter: true },
    );
    assert.match(lost.join('\n'), /fast: 10 of 100 samples never reached/);
    const extra = judgeRecovery(
      report({
        samples: {
          sent: { fast: 1, slow: 0, devices: 0, snapshots: 0 },
          accepted: { fast: 2, slow: 0, devices: 0, snapshots: 0 },
        },
      }),
      { readyAfter: true },
    );
    assert.match(extra.join('\n'), /accepted 2 but only 1/);
    const rest = judgeRecovery(report({ unexpected_failures: 3 }), {
      readyAfter: false,
    });
    assert.match(rest.join('\n'), /3 unexpected failures/);
    assert.match(rest.join('\n'), /did not become ready/);
  });
});
