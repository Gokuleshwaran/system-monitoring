// The admin's network-interface override (E4-3, AC5). The default-route detection that uses the result is
// E4-6; here only the check "does the named interface exist with an IPv4 address" is made, so a typo falls
// back to default-route detection with a warning instead of reporting no address.

export interface InterfaceAddress {
  readonly family: string | number;
  readonly internal: boolean;
}
/** The shape of `os.networkInterfaces()`. */
export type InterfaceMap = Readonly<
  Record<string, readonly InterfaceAddress[] | undefined>
>;

const hasIPv4Family = (address: InterfaceAddress): boolean =>
  address.family === 'IPv4' || address.family === 4;

/**
 * Returns the override name when that interface exists and has a non-loopback IPv4 address. Otherwise it
 * calls `warn` and returns `null`, which means "use default-route detection".
 */
export function resolveInterfaceOverride(
  override: string | null,
  interfaces: InterfaceMap,
  warn: (message: string) => void,
): string | null {
  if (override === null) return null;
  const addresses = interfaces[override];
  if (!addresses) {
    warn(
      `Configured network interface "${override}" does not exist; using default-route detection.`,
    );
    return null;
  }
  if (
    !addresses.some((address) => hasIPv4Family(address) && !address.internal)
  ) {
    warn(
      `Configured network interface "${override}" has no usable IPv4 address; using default-route detection.`,
    );
    return null;
  }
  return override;
}
