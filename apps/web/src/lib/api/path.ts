// Builds the URL of a contract (E8-3): `{param}` placeholders are filled and encoded, and the machine IP always goes
// through `encodeIpForPath`, so the selected machine is encoded the same way everywhere (IPv6 colons included).
import { encodeIpForPath } from '@smd/validation';
import { ApiProblem } from './problem';

export type PathParams = Readonly<Record<string, string | number>>;
export type QueryValue =
  string | number | boolean | null | undefined | readonly (string | number)[];
export type QueryParams = Readonly<Record<string, QueryValue>>;

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function buildPath(template: string, params: PathParams = {}): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = params[name];
    if (value === undefined || String(value) === '') {
      throw new ApiProblem({
        code: 'invalid_request',
        status: 0,
        message: `Missing path parameter ${name}`,
        retryable: false,
      });
    }
    if (name === 'ip') {
      try {
        return encodeIpForPath(String(value));
      } catch {
        throw new ApiProblem({
          code: 'invalid_request',
          status: 0,
          message: 'The machine address is not a valid IP address',
          retryable: false,
        });
      }
    }
    return encodeURIComponent(String(value));
  });
}

/** `?a=1&b=x,y`: null and undefined are left out, arrays are comma separated, keys are sorted for stable cache keys. */
export function buildQuery(query: QueryParams = {}): string {
  const search = new URLSearchParams();
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    search.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}
