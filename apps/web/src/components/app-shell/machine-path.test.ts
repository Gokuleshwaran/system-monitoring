import { describe, expect, it } from 'vitest';
import { machineIpFromPath } from './machine-path';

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
