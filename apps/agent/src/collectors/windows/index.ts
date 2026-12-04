import { createNvidiaCollector } from '../gpu/nvidia.js';
import type { PlatformAdapter } from '../types.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
} from './cpu-memory.js';
import {
  createDiskIoCollector,
  createNetTotalsCollector,
  createNicsCollector,
  createVolumesCollector,
} from './disk-network.js';
import { PowerShellHost } from './powershell-host.js';
import {
  createProcessInventoryCollector,
  createTopProcessesCollector,
} from './processes.js';

/** The Windows adapter. */
export function createWindowsAdapter(
  host: PowerShellHost = new PowerShellHost(),
): PlatformAdapter {
  // The host starts its process on first use, so an adapter that is only inspected costs nothing.
  const gpu = createNvidiaCollector();
  return {
    platform: 'windows',
    collectors: [
      createCpuCollector(),
      createMemoryCollector(),
      createSystemCollector(),
      createNetTotalsCollector(),
      createDiskIoCollector(host),
      createVolumesCollector(host),
      createNicsCollector(host),
      gpu,
      createTopProcessesCollector(host),
      createProcessInventoryCollector(host),
    ],
    powershell: host,
    close: () => {
      gpu.stop();
      host.close();
    },
  };
}
