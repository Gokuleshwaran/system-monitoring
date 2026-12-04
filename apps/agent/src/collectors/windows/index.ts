import type { PlatformAdapter } from '../types.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
} from './cpu-memory.js';
import { PowerShellHost } from './powershell-host.js';

/** The Windows adapter. Disk and network (E4-12), GPU (E4-13) and processes (E4-15) are added by their stories. */
export function createWindowsAdapter(
  host: PowerShellHost = new PowerShellHost(),
): PlatformAdapter {
  // The host starts its process on first use, so an adapter that is only inspected costs nothing.
  return {
    platform: 'windows',
    collectors: [
      createCpuCollector(),
      createMemoryCollector(),
      createSystemCollector(),
    ],
    powershell: host,
  };
}
