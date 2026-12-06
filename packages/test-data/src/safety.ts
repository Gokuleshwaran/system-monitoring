// The data safety scan (E11-2): test data must hold only documentation addresses and invented names. Run it over any
// dataset before it leaves a test; the package's own tests run it over everything the generators produce.
import { isDocumentationIp } from './network.js';

const IPV4_ANYWHERE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const SYNTHETIC_HOSTNAME = /^sim-(?:linux|windows)-\d{3}$/;
const EMAIL = /[^\s@]+@(?!example\.test\b)[^\s@]+/;
const USER_PATH =
  /(?:\/home\/[^/\s]+|\/Users\/[^/\s]+|[A-Za-z]:\\Users\\[^\\\s]+)/;

/** Everything in `value` that is not safe synthetic data, as readable findings. Empty means clean. */
export function findUnsafeValues(value: unknown, path = '$'): string[] {
  if (typeof value === 'string') {
    const findings: string[] = [];
    for (const ip of value.match(IPV4_ANYWHERE) ?? []) {
      if (!isDocumentationIp(ip)) {
        findings.push(
          `${path}: address ${ip} is outside the documentation ranges`,
        );
      }
    }
    if (EMAIL.test(value))
      findings.push(`${path}: looks like a real e-mail address`);
    if (USER_PATH.test(value)) findings.push(`${path}: contains a user path`);
    return findings;
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findUnsafeValues(item, `${path}[${i}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => {
      const here = `${path}.${key}`;
      const own =
        key === 'hostname' &&
        typeof item === 'string' &&
        !SYNTHETIC_HOSTNAME.test(item)
          ? [`${here}: host name ${item} is not an invented sim-* name`]
          : [];
      return [...own, ...findUnsafeValues(item, here)];
    });
  }
  return [];
}

/** Throws when `value` holds anything unsafe. */
export function assertSyntheticOnly(value: unknown): void {
  const findings = findUnsafeValues(value);
  if (findings.length > 0) {
    throw new Error(
      `Test data is not safe:\n${findings.map((f) => `  - ${f}`).join('\n')}`,
    );
  }
}
