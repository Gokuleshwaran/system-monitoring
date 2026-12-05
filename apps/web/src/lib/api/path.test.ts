import { describe, expect, it } from 'vitest';
import { buildPath, buildQuery } from './path';
import { ApiProblem } from './problem';

describe('buildPath', () => {
  it('fills the machine IP of an IPv4 address unchanged', () => {
    expect(buildPath('/api/v1/machines/{ip}', { ip: '10.0.0.11' })).toBe(
      '/api/v1/machines/10.0.0.11',
    );
  });

  it('percent-encodes the colons of an IPv6 address in its canonical form', () => {
    expect(
      buildPath('/api/v1/machines/{ip}/metrics/latest', {
        ip: '2001:0DB8:0:0:0:0:0:1',
      }),
    ).toBe('/api/v1/machines/2001%3Adb8%3A%3A1/metrics/latest');
  });

  it('encodes other parameters as one path segment', () => {
    expect(
      buildPath('/api/v1/alert-rules/{rule_key}', { rule_key: 'a/b c' }),
    ).toBe('/api/v1/alert-rules/a%2Fb%20c');
  });

  it('refuses a missing parameter and an invalid IP without producing a URL', () => {
    for (const run of [
      () => buildPath('/api/v1/machines/{ip}', {}),
      () => buildPath('/api/v1/machines/{ip}', { ip: '10.0.0.999' }),
      () => buildPath('/api/v1/machines/{ip}', { ip: '10.0.0.0/24' }),
    ]) {
      try {
        run();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ApiProblem);
        expect((error as ApiProblem).code).toBe('invalid_request');
      }
    }
  });
});

describe('buildQuery', () => {
  it('sorts keys, joins arrays with commas and leaves out null and undefined', () => {
    expect(
      buildQuery({ b: 2, a: 'x', c: null, d: undefined, e: ['cpu', 'mem'] }),
    ).toBe('?a=x&b=2&e=cpu%2Cmem');
  });

  it('is empty when there is nothing to send', () => {
    expect(buildQuery()).toBe('');
    expect(buildQuery({ a: undefined })).toBe('');
  });
});
