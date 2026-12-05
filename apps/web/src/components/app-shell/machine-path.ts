// The machine in context (E8-5): the URL is the only source of the selected machine (design decision D7), so the
// shell reads it from the path `/machines/<ip>/...`. An address that does not decode to a valid IP counts as no machine.
import { decodeIpFromPath } from '@smd/validation';

export function machineIpFromPath(pathname: string): string | null {
  const match = /^\/machines\/([^/]+)(?:\/|$)/.exec(pathname);
  if (match === null || match[1] === undefined) return null;
  try {
    return decodeIpFromPath(match[1]);
  } catch {
    return null;
  }
}
