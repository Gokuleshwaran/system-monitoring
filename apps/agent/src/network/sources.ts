// The real sources of the default-route interface for each platform (E4-6).
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { SupportedPlatform } from '../collectors/types.js';
import type { PowerShellHost } from '../collectors/windows/powershell-host.js';
import {
  WINDOWS_DEFAULT_ROUTE_SCRIPT,
  parseLinuxDefaultRoute,
  parseWindowsDefaultRoute,
} from './primary-ip.js';
import type { InterfaceAddresses, PrimaryIpSources } from './primary-ip.js';

const LINUX_ROUTE_TABLE = '/proc/net/route';

export function createPrimaryIpSources(
  platform: SupportedPlatform,
  options: {
    readonly host?: PowerShellHost;
    readonly overrideInterface?: string | null;
    readonly interfaces?: () => InterfaceAddresses;
  } = {},
): PrimaryIpSources {
  const defaultRouteInterface =
    platform === 'linux'
      ? async () =>
          parseLinuxDefaultRoute(await readFile(LINUX_ROUTE_TABLE, 'utf8'))
      : async () => {
          if (!options.host) throw new Error('no PowerShell host');
          const result = await options.host.run(WINDOWS_DEFAULT_ROUTE_SCRIPT);
          if (!result.ok) throw new Error(result.reason);
          return parseWindowsDefaultRoute(result.json);
        };
  return {
    defaultRouteInterface,
    interfaces: options.interfaces ?? (() => networkInterfaces()),
    overrideInterface: options.overrideInterface ?? null,
  };
}
