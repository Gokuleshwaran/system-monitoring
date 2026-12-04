// Queue stub (E4-2). The bounded SQLite buffer and its overflow policy arrive in E5. Collector code must never
// import this module.
export interface Queue {
  readonly kind: 'stub';
}

export function createQueueStub(): Queue {
  return { kind: 'stub' };
}
