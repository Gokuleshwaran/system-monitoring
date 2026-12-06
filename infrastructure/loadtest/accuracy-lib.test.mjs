import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compareIdentity,
  formatRows,
  verdict,
  withinPercent,
} from './accuracy-lib.mjs';

const GIB = 1024 ** 3;
const os = {
  hostname: 'sim-linux-001',
  cpuCores: 8,
  ramTotalBytes: 16 * GIB,
  processCount: 200,
  osVersion: 'Ubuntu 24.04 LTS',
  primaryIp: '192.0.2.10',
};
const agent = {
  hostname: 'sim-linux-001',
  cpu_logical_cores: 8,
  ram_total_bytes: 16 * GIB - 1000,
  process_count: 210,
  os_version: 'Ubuntu 24.04 LTS',
  primaryIp: '192.0.2.10',
};

describe('withinPercent', () => {
  it('compares relative difference and refuses non-numbers and a zero expectation', () => {
    assert.equal(withinPercent(101, 100, 1), true);
    assert.equal(withinPercent(102, 100, 1), false);
    assert.equal(withinPercent(98, 100, 2), true);
    assert.equal(withinPercent(NaN, 100, 1), false);
    assert.equal(withinPercent(1, 0, 50), false);
  });
});

describe('compareIdentity', () => {
  it('passes when the agent matches the operating system within tolerance', () => {
    const rows = compareIdentity(agent, os);
    assert.ok(
      rows.every((r) => r.status === 'pass'),
      formatRows(rows),
    );
    assert.equal(verdict(rows), 0);
  });
  it('fails on a different host name, core count, RAM, OS version or address', () => {
    const rows = compareIdentity(
      {
        ...agent,
        hostname: 'container-id',
        cpu_logical_cores: 2,
        ram_total_bytes: 8 * GIB,
        os_version: 'Alpine',
        primaryIp: '172.17.0.2',
      },
      os,
    );
    assert.deepEqual(
      rows
        .filter((r) => r.status === 'fail')
        .map((r) => r.name)
        .sort(),
      [
        'OS version',
        'RAM total',
        'host name',
        'logical CPU cores',
        'primary IPv4',
      ],
    );
    assert.equal(verdict(rows), 1);
  });
  it('a value the agent could not report is a failure, never a pass', () => {
    const rows = compareIdentity(
      {
        ...agent,
        hostname: null,
        ram_total_bytes: null,
        cpu_logical_cores: null,
        process_count: null,
      },
      os,
    );
    assert.equal(rows.filter((r) => r.status === 'fail').length, 4);
  });
  it('a value the OS side cannot give is skipped and listed, not assumed', () => {
    const rows = compareIdentity(agent, {
      ...os,
      processCount: null,
      osVersion: null,
      primaryIp: null,
    });
    assert.deepEqual(
      rows
        .filter((r) => r.status === 'skipped')
        .map((r) => r.name)
        .sort(),
      ['OS version', 'primary IPv4', 'process count'],
    );
    assert.equal(verdict(rows), 0);
  });
  it('the process count tolerates churn but not a container-sized list', () => {
    assert.equal(
      compareIdentity({ ...agent, process_count: 240 }, os).find(
        (r) => r.name === 'process count',
      ).status,
      'pass',
    );
    assert.equal(
      compareIdentity({ ...agent, process_count: 8 }, os).find(
        (r) => r.name === 'process count',
      ).status,
      'fail',
    );
  });
});
