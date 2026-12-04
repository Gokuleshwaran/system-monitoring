export const MIN_NODE_MAJOR = 22;

export class UnsupportedNodeVersionError extends Error {
  constructor(version: string) {
    super(
      `Node.js ${version} is not supported: the agent needs Node.js ${MIN_NODE_MAJOR} or newer.`,
    );
    this.name = 'UnsupportedNodeVersionError';
  }
}

/** Throws when the running Node.js is older than the supported major version (E4-2, AC5). */
export function assertNodeVersion(
  version: string = process.versions.node,
): void {
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new UnsupportedNodeVersionError(version);
  }
}
