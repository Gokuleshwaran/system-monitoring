// Parsers for `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` output (E4-13). Values that the tool
// reports as `[N/A]` or `[Not Supported]` are `null` (unavailable), never 0.
import type { RawGpuDevice } from '../../normalize/raw.js';
import { MAX_DEVICE_NAME_LENGTH } from '@smd/shared-types';
import type { UnavailableReason } from '../types.js';

const MIB = 1024 * 1024;

export interface GpuReading {
  readonly index: number;
  readonly device: RawGpuDevice;
  readonly driverVersion: string | null;
}

function numberOrNull(text: string | undefined): number | null {
  if (text === undefined || !/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * One CSV line: index, name, utilization %, memory used MiB, memory total MiB, temperature C, power W,
 * driver version. Returns `null` for a line that does not have that shape (a warning, an error text).
 */
export function parseGpuLine(line: string): GpuReading | null {
  const fields = line.split(',').map((field) => field.trim());
  if (fields.length !== 8) return null;
  const [index, name, util, memUsed, , temp, power, driver] = fields;
  if (index === undefined || !/^\d+$/.test(index)) return null;
  if (name === undefined || name === '') return null;
  const used = numberOrNull(memUsed);
  const label = `GPU ${index} ${name}`.slice(0, MAX_DEVICE_NAME_LENGTH);
  return {
    index: Number(index),
    driverVersion: driver && /^[\w.-]+$/.test(driver) ? driver : null,
    device: {
      device: label,
      utilPct: numberOrNull(util),
      memUsedBytes: used === null ? null : Math.round(used * MIB),
      tempC: numberOrNull(temp),
      powerW: numberOrNull(power),
    },
  };
}

/** Why nvidia-smi printed an error instead of a table. */
export function classifyGpuError(text: string): UnavailableReason {
  if (
    /insufficient permissions|permission denied|access is denied/i.test(text)
  ) {
    return 'permission_denied';
  }
  // No driver, no device: this host has no usable NVIDIA GPU.
  if (
    /couldn't communicate|could not communicate|no devices were found|driver/i.test(
      text,
    )
  ) {
    return 'unsupported';
  }
  return 'error';
}
