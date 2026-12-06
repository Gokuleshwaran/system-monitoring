// The machine in context (E8-5): the URL is the only source of the selected machine (design decision D7), so the
// shell reads it from the path `/machines/<ip>/...`. An address that does not decode to a valid IP counts as no machine.
import { decodeIpFromPath, encodeIpForPath } from '@smd/validation';

export function machineIpFromPath(pathname: string): string | null {
  const match = /^\/machines\/([^/]+)(?:\/|$)/.exec(pathname);
  if (match === null || match[1] === undefined) return null;
  try {
    return decodeIpFromPath(match[1]);
  } catch {
    return null;
  }
}

export type MachineSegment =
  | { readonly kind: 'ok'; readonly ip: string }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'ipv6'; readonly ip: string };

/**
 * Reads the `[ip]` route segment (E8-7). The API accepts IPv4 only in release 1, so a valid IPv6 address is told apart
 * from a malformed one and no request is made for either.
 */
export function parseMachineSegment(segment: string): MachineSegment {
  let ip: string;
  try {
    ip = decodeIpFromPath(segment);
  } catch {
    return { kind: 'invalid' };
  }
  return ip.includes(':') ? { kind: 'ipv6', ip } : { kind: 'ok', ip };
}

/**
 * The page of `newIp` that matches the current page: `/machines/<old>/history` becomes `/machines/<new>/history`.
 * Anywhere else it is the machine's overview. The URL stays the only holder of the selection (design D7).
 */
export function machinePathFor(pathname: string, newIp: string): string {
  const base = `/machines/${encodeIpForPath(newIp)}`;
  const match = /^\/machines\/[^/]+(\/.*)?$/.exec(pathname);
  const rest = match?.[1] ?? '';
  return rest === '/' ? base : `${base}${rest}`;
}
