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

/** The Linux adapter. GPU (E4-13) and processes (E4-14) are added by their stories. */
export function createLinuxAdapter(): PlatformAdapter {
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
    ],
  };
}
