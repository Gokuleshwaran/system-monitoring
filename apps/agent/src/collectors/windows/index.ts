import type { PlatformAdapter } from '../types.js';

/** The Windows adapter. Collectors are added by the Windows stories (E4-10, E4-12, E4-13, E4-15). */
export function createWindowsAdapter(): PlatformAdapter {
  return { platform: 'windows', collectors: [] };
}
