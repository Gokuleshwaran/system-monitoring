import { existsSync } from 'node:fs';
import { arch } from 'node:os';
import { createNvidiaCollector } from '../gpu/nvidia.js';
import type { PlatformAdapter } from '../types.js';
import {
  createCpuCollector,
  createMemoryCollector,
  createSystemCollector,
  readProcFile,
} from './cpu-memory.js';
import {
  createDiskIoCollector,
  createExplicitVolumesCollector,
  createNetTotalsCollector,
  createNicsCollector,
  createVolumesCollector,
} from './disk-network.js';
import {
  createHostListPids,
  createHostReader,
  DEFAULT_PROC_ROOT,
  hostViewFromEnv,
} from './host-view.js';
import type { HostView } from './host-view.js';
import {
  createProcessInventoryCollector,
  createTopProcessesCollector,
} from './processes.js';

/**
 * The Linux adapter. `view` says where the host's `/proc` and `os-release` are and which volumes to report; by default
 * it is read from the environment (`AGENT_HOST_PROC`, `AGENT_HOST_OS_RELEASE`, `AGENT_DISK_PATHS`) and, with none set
 * on a native host, every path maps to itself.
 */
export function createLinuxAdapter(
  view: HostView = hostViewFromEnv(process.env, existsSync('/.dockerenv')),
): PlatformAdapter {
  const gpu = createNvidiaCollector();
  const read = createHostReader(view, readProcFile);
  const listPids = createHostListPids(view);
  // In the Docker agent the process's own host name is the container's unless it shares the host's network
  // namespace; the host's name is read from the host's procfs either way.
  const hostName =
    view.procRoot === DEFAULT_PROC_ROOT
      ? undefined
      : { hostname: () => read('/proc/sys/kernel/hostname'), arch };
  return {
    platform: 'linux',
    collectors: [
      createCpuCollector(read),
      createMemoryCollector(read),
      createSystemCollector(read, hostName),
      createNetTotalsCollector(read),
      createDiskIoCollector(read),
      view.diskPaths === null
        ? createVolumesCollector(read)
        : createExplicitVolumesCollector(view.diskPaths),
      createNicsCollector(read),
      gpu,
      createTopProcessesCollector(read, listPids),
      createProcessInventoryCollector(read, listPids),
    ],
    close: () => gpu.stop(),
  };
}
