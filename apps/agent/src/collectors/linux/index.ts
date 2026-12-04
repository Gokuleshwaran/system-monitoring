import type { PlatformAdapter } from '../types.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
} from './cpu-memory.js';

/** The Linux adapter. Disk and network (E4-11), GPU (E4-13) and processes (E4-14) are added by their stories. */
export function createLinuxAdapter(): PlatformAdapter {
  return {
    platform: 'linux',
    collectors: [
      createCpuCollector(),
      createMemoryCollector(),
      createSystemCollector(),
    ],
  };
}
