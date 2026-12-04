import type { PlatformAdapter } from '../types.js';

/** The Linux adapter. Collectors are added by the Linux stories (E4-9, E4-11, E4-13, E4-14). */
export function createLinuxAdapter(): PlatformAdapter {
  return { platform: 'linux', collectors: [] };
}
