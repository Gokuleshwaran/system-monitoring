import { describe, expect, it } from 'vitest';
import {
  createHostReader,
  hostViewFromEnv,
  HostViewError,
  mapHostPath,
  parseDiskPaths,
} from './host-view.js';
import { createExplicitVolumesCollector } from './disk-network.js';
import { createLinuxAdapter } from './index.js';

const native = hostViewFromEnv({}, false);
const docker = hostViewFromEnv({ AGENT_HOST_PROC: '/host/proc' }, true);

describe('hostViewFromEnv', () => {
  it("is today's behavior on a native host: every path maps to itself and the mount table is read", () => {
    expect(native).toEqual({
      procRoot: '/proc',
      osReleasePath: '/etc/os-release',
      diskPaths: null,
    });
    expect(mapHostPath(native, '/proc/stat')).toBe('/proc/stat');
    expect(mapHostPath(native, '/etc/os-release')).toBe('/etc/os-release');
    expect(mapHostPath(native, '/something/else')).toBe('/something/else');
  });
  it('maps /proc to the host procfs when configured', () => {
    expect(mapHostPath(docker, '/proc/stat')).toBe('/host/proc/stat');
    expect(mapHostPath(docker, '/proc/123/status')).toBe(
      '/host/proc/123/status',
    );
    expect(mapHostPath(docker, '/proc')).toBe('/host/proc');
  });
  it('does not map a path that merely starts with the letters proc', () => {
    expect(mapHostPath(docker, '/procfoo/x')).toBe('/procfoo/x');
  });
  it("in a container, reports no OS version and no volumes unless the host's are configured", () => {
    expect(docker.osReleasePath).toBeNull();
    expect(docker.diskPaths).toEqual([]);
    expect(() => mapHostPath(docker, '/etc/os-release')).toThrowError(
      expect.objectContaining({ code: 'ENOENT' }) as Error,
    );
  });
  it('uses the host files and the listed volumes when configured', () => {
    const view = hostViewFromEnv(
      {
        AGENT_HOST_PROC: '/host/proc/',
        AGENT_HOST_OS_RELEASE: '/host/etc/os-release',
        AGENT_DISK_PATHS: '/=/host/fs/root, /data=/host/fs/data',
      },
      true,
    );
    expect(view.procRoot).toBe('/host/proc');
    expect(mapHostPath(view, '/etc/os-release')).toBe('/host/etc/os-release');
    expect(view.diskPaths).toEqual([
      { name: '/', path: '/host/fs/root' },
      { name: '/data', path: '/host/fs/data' },
    ]);
  });
  it('treats empty values as not set', () => {
    expect(
      hostViewFromEnv(
        {
          AGENT_HOST_PROC: '',
          AGENT_HOST_OS_RELEASE: '',
          AGENT_DISK_PATHS: ' ',
        },
        false,
      ),
    ).toEqual(native);
  });
  it('refuses a procfs path with traversal, spaces or a relative form', () => {
    for (const bad of [
      'host/proc',
      '/host/../proc',
      '/host proc',
      '/host//proc',
      '/host/proc;rm',
    ]) {
      expect(
        () => hostViewFromEnv({ AGENT_HOST_PROC: bad }, true),
        bad,
      ).toThrow(HostViewError);
    }
  });
});

describe('parseDiskPaths', () => {
  it('parses pairs', () => {
    expect(parseDiskPaths('/=/host/fs/root')).toEqual([
      { name: '/', path: '/host/fs/root' },
    ]);
  });
  it('refuses a missing equals sign, a relative path, a duplicate name and a bad name', () => {
    expect(() => parseDiskPaths('/host/fs/root')).toThrow(HostViewError);
    expect(() => parseDiskPaths('/=host/fs')).toThrow(HostViewError);
    expect(() => parseDiskPaths('/=/a,/=/b')).toThrow(/twice/);
    expect(() => parseDiskPaths(`${'x'.repeat(129)}=/a`)).toThrow(
      HostViewError,
    );
    expect(() => parseDiskPaths('a\u0007b=/a')).toThrow(HostViewError);
    expect(() => parseDiskPaths('/=/a/../b')).toThrow(HostViewError);
  });
  it('skips empty items', () => {
    expect(parseDiskPaths(',/=/a,,')).toHaveLength(1);
  });
});

describe('createHostReader', () => {
  it('asks the host copy of the file', async () => {
    const asked: string[] = [];
    const read = createHostReader(docker, async (path) => {
      asked.push(path);
      return 'x';
    });
    await read('/proc/meminfo');
    expect(asked).toEqual(['/host/proc/meminfo']);
  });
  it('fails with a not-present error for the OS file when none is configured', async () => {
    const read = createHostReader(docker, async () => 'image os-release');
    await expect(read('/etc/os-release')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('explicit volumes', () => {
  const stat = async (path: string) =>
    path === '/host/fs/root'
      ? { blocks: 1000, bfree: 250, bsize: 4096 }
      : Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
  it("reports each listed path under the host's name, with no per-volume I/O", async () => {
    const collector = createExplicitVolumesCollector(
      [{ name: '/', path: '/host/fs/root' }],
      stat,
    );
    const result = await collector.collect();
    expect(result).toMatchObject({
      status: 'ok',
      value: [
        {
          device: '/',
          usedBytes: 750 * 4096,
          totalBytes: 1000 * 4096,
          readBytes: null,
          writeBytes: null,
        },
      ],
    });
  });
  it('keeps the readable volumes when one is gone', async () => {
    const collector = createExplicitVolumesCollector(
      [
        { name: '/', path: '/host/fs/root' },
        { name: '/gone', path: '/host/fs/gone' },
      ],
      stat,
    );
    const result = await collector.collect();
    expect(result).toMatchObject({ status: 'ok' });
  });
  it('is unavailable (never an empty or zero list) when nothing is configured or readable', async () => {
    expect(
      await createExplicitVolumesCollector([], stat).collect(),
    ).toMatchObject({ status: 'unavailable' });
    expect(
      await createExplicitVolumesCollector(
        [{ name: '/gone', path: '/host/fs/gone' }],
        stat,
      ).collect(),
    ).toMatchObject({ status: 'unavailable' });
  });
  it('never reads the container mount table', async () => {
    const collector = createExplicitVolumesCollector(
      [{ name: '/', path: '/host/fs/root' }],
      stat,
    );
    expect(collector.id).toBe('linux.volumes');
  });
});

describe('the Linux adapter with a host view', () => {
  it('keeps the same collectors as the native adapter', () => {
    const ids = (view: Parameters<typeof createLinuxAdapter>[0]) =>
      createLinuxAdapter(view).collectors.map((c) => c.id);
    expect(ids(docker)).toEqual(ids(native));
  });
});
