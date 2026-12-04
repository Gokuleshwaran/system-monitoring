import type { PlatformAdapter } from '../types.js';
import { PowerShellHost } from './powershell-host.js';

/** The Windows adapter. Collectors are added by the Windows stories (E4-10, E4-12, E4-13, E4-15). */
export function createWindowsAdapter(
  host: PowerShellHost = new PowerShellHost(),
): PlatformAdapter {
  // The host starts its process on first use, so an adapter that is only inspected costs nothing.
  return { platform: 'windows', collectors: [], powershell: host };
}
