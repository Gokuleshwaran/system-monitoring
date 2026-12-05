import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LINUX_QUEUE_DIRECTORY,
  resolveQueueDirectory,
} from './directory.js';

describe('resolveQueueDirectory (E7-16)', () => {
  it('uses AGENT_QUEUE_DIR when it is set', () => {
    expect(resolveQueueDirectory('linux', { AGENT_QUEUE_DIR: '/data/q' })).toBe(
      '/data/q',
    );
    expect(
      resolveQueueDirectory('win32', { AGENT_QUEUE_DIR: String.raw`E:\q` }),
    ).toBe(String.raw`E:\q`);
  });

  it('falls back to the per-OS default, also for an empty value', () => {
    expect(resolveQueueDirectory('linux', {})).toBe(
      DEFAULT_LINUX_QUEUE_DIRECTORY,
    );
    expect(resolveQueueDirectory('linux', { AGENT_QUEUE_DIR: '' })).toBe(
      DEFAULT_LINUX_QUEUE_DIRECTORY,
    );
    expect(resolveQueueDirectory('win32', {}, 'D:/PD')).toMatch(
      /D:.PD.SmdAgent.queue$/,
    );
    expect(resolveQueueDirectory('win32', {}, undefined)).toMatch(
      /ProgramData.SmdAgent.queue$/,
    );
  });
});
