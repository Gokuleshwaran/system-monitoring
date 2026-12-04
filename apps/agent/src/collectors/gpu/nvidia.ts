// The NVIDIA GPU collector (E4-13): the latest table from the long-lived `nvidia-smi` loop process. Hosts
// without NVIDIA hardware or driver report `unsupported`; other GPU vendors are not collected in release 1.
import type { RawGpu } from '../../normalize/raw.js';
import { ok, unavailable } from '../types.js';
import type { Collector } from '../types.js';
import { NvidiaSmiStream } from './nvidia-stream.js';

/** How long the first read waits for the process to print its first table. */
const FIRST_READ_WAIT_MS = 3000;

export function createNvidiaCollector(
  stream: NvidiaSmiStream = new NvidiaSmiStream(),
): Collector<RawGpu> & { stop(): void } {
  return {
    id: 'nvidia.gpu',
    group: 'slow',
    async collect() {
      stream.start();
      await stream.ready(FIRST_READ_WAIT_MS);
      const state = stream.current();
      if (state.status === 'starting') {
        return unavailable('error', 'no data from nvidia-smi yet');
      }
      if (state.status === 'unavailable') return unavailable(state.reason);
      const driverVersion =
        state.readings.find((reading) => reading.driverVersion !== null)
          ?.driverVersion ?? null;
      return ok({
        vendor: 'nvidia',
        driverVersion,
        devices: state.readings.map((reading) => reading.device),
      });
    },
    stop: () => stream.stop(),
  };
}
