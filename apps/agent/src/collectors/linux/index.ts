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
import {
  createProcessInventoryCollector,
  createTopProcessesCollector,
} from './processes.js';

/** The Linux adapter. */
export function createLinuxAdapter(): PlatformAdapter {
  const gpu = createNvidiaCollector();
  return {
    platform: 'linux',
    collectors: [
      createCpuCollector(),
      createMemoryCollector(),
      createSystemCollector(),
      createNetTotalsCollector(),
      createDiskIoCollector(),
      createVolumesCollector(),
      createNicsCollector(),
      gpu,
      createTopProcessesCollector(),
      createProcessInventoryCollector(),
    ],
    close: () => gpu.stop(),
  };
}
