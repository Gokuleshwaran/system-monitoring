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

/** The Linux adapter. Processes (E4-14) are added by their story. */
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
    ],
    close: () => gpu.stop(),
  };
}
