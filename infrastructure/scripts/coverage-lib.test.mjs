import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateGates, formatTable, moduleLines } from './coverage-lib.mjs';

const f = (covered, total) => ({ lines: { total, covered } });
const root = '/repo/apps/api';
const summary = {
  total: f(0, 0),
  '/repo/apps/api/src/worker/a.ts': f(90, 100),
  '/repo/apps/api/src/worker/b.ts': f(50, 100),
  '/repo/apps/api/src/worker/a.test.ts': f(0, 500),
  '/repo/apps/api/src/auth/guard.ts': f(80, 100),
  '/repo/apps/api/src/other/x.ts': f(0, 100),
};

describe('moduleLines', () => {
  it('sums the files under a prefix and ignores test files and other folders', () => {
    const r = moduleLines(summary, ['src/worker'], root);
    assert.equal(r.files, 2);
    assert.equal(r.total, 200);
    assert.equal(r.covered, 140);
    assert.equal(r.pct, 70);
  });
  it('matches a single file path and handles Windows separators', () => {
    const win = { 'C:\\repo\\apps\\api\\src\\auth\\guard.ts': f(1, 2) };
    assert.equal(moduleLines(win, ['src/auth'], 'C:/repo/apps/api').files, 1);
    assert.equal(moduleLines(summary, ['src/auth/guard.ts'], root).files, 1);
  });
  it('a prefix is a folder, not a name prefix', () => {
    assert.equal(moduleLines(summary, ['src/wor'], root).files, 0);
  });
});

describe('evaluateGates', () => {
  const gates = [
    {
      name: 'worker',
      workspace: 'apps/api',
      include: ['src/worker'],
      minLines: 70,
    },
    {
      name: 'auth',
      workspace: 'apps/api',
      include: ['src/auth'],
      minLines: 85,
    },
  ];
  it('passes at the threshold and fails below it', () => {
    const r = evaluateGates({ 'apps/api': { root, summary } }, gates);
    assert.equal(r[0].status, 'pass');
    assert.equal(r[1].status, 'fail');
    assert.match(r[1].note, /below 85%/);
  });
  it('fails a gate that measures nothing or has no summary, never passes silently', () => {
    const none = evaluateGates({ 'apps/api': { root, summary } }, [
      {
        name: 'x',
        workspace: 'apps/api',
        include: ['src/nothing'],
        minLines: 1,
      },
    ]);
    assert.equal(none[0].status, 'fail');
    assert.match(none[0].note, /measures nothing/);
    const missing = evaluateGates({}, gates);
    assert.ok(missing.every((r) => r.status === 'fail'));
  });
  it('formats a markdown table', () => {
    const text = formatTable(
      evaluateGates({ 'apps/api': { root, summary } }, gates),
    );
    assert.match(text, /\| worker \| apps\/api \| 2 \| 70% \| 70% \| pass \|/);
  });
});
