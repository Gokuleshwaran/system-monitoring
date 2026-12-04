import { createLinuxAdapter } from './linux/index.js';
import type { PlatformAdapter, SupportedPlatform } from './types.js';
import { createWindowsAdapter } from './windows/index.js';

export * from './types.js';

/** Loads the adapter for a platform. Only the selected platform's adapter runs. */
export function loadAdapter(platform: SupportedPlatform): PlatformAdapter {
  return platform === 'linux' ? createLinuxAdapter() : createWindowsAdapter();
}
