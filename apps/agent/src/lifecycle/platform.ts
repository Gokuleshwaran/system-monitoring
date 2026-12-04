import type { SupportedPlatform } from '../collectors/types.js';

export class UnsupportedPlatformError extends Error {
  constructor(platform: string) {
    super(
      `Unsupported platform "${platform}": the agent runs on Linux and Windows only.`,
    );
    this.name = 'UnsupportedPlatformError';
  }
}

/** Maps `process.platform` to a supported platform, or throws a clear error (E4-2, AC1). */
export function selectPlatform(
  platform: string = process.platform,
): SupportedPlatform {
  if (platform === 'linux') return 'linux';
  if (platform === 'win32') return 'windows';
  throw new UnsupportedPlatformError(platform);
}
