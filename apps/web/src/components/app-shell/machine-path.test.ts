import { describe, expect, it } from 'vitest';
import {
  machineIpFromPath,
  machinePathFor,
  parseMachineSegment,
} from './machine-path';

describe('machineIpFromPath', () => {
  it.each([
    ['/machines/10.0.0.11', '10.0.0.11'],
    ['/machines/10.0.0.11/history', '10.0.0.11'],
    ['/machines/2001%3Adb8%3A%3A1/processes', '2001:db8::1'],
  ])('reads the machine of %s', (path, ip) => {
    expect(machineIpFromPath(path)).toBe(ip);
  });

  it.each([
    '/',
    '/machines',
    '/machines/',
    '/alerts',
    '/machines/not-an-ip',
    '/machines/10.0.0.999',
    '/machines/%E0%A4%A',
  ])('finds no machine in %s', (path) => {
    expect(machineIpFromPath(path)).toBeNull();
  });
});

describe('parseMachineSegment', () => {
  it('accepts an IPv4 address', () => {
    expect(parseMachineSegment('10.0.0.11')).toEqual({
      kind: 'ok',
      ip: '10.0.0.11',
    });
  });
  it('tells IPv6 apart from a malformed address', () => {
    expect(parseMachineSegment('2001%3Adb8%3A%3A1')).toEqual({
      kind: 'ipv6',
      ip: '2001:db8::1',
    });
    for (const bad of ['not-an-ip', '10.0.0.999', '%E0%A4%A', '']) {
      expect(parseMachineSegment(bad)).toEqual({ kind: 'invalid' });
    }
  });
});

describe('machinePathFor', () => {
  it.each([
    ['/machines/10.0.0.11/history', '10.0.0.12', '/machines/10.0.0.12/history'],
    ['/machines/10.0.0.11', '10.0.0.12', '/machines/10.0.0.12'],
    ['/machines/10.0.0.11/', '10.0.0.12', '/machines/10.0.0.12'],
    ['/', '10.0.0.12', '/machines/10.0.0.12'],
    ['/alerts', '10.0.0.12', '/machines/10.0.0.12'],
  ])('%s -> %s', (from, ip, to) => {
    expect(machinePathFor(from, ip)).toBe(to);
  });
});
