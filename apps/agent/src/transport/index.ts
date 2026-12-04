// Transport stub (E4-2). Sending batches, authentication, retries and the heartbeat arrive in E5/E6. Collector
// code must never import this module.
export interface Transport {
  readonly kind: 'stub';
}

export function createTransportStub(): Transport {
  return { kind: 'stub' };
}
