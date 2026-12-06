import { describe, expect, it } from 'vitest';
import { hostViewFromEnv } from '../collectors/linux/host-view.js';
import {
  assertHostView,
  checkHostView,
  detectContainer,
  type HostViewCheckDeps,
} from './host-view-check.js';

/** A correctly configured Docker agent: host network (same name), host procfs, a mounted host path. */
function deps(
  over: Partial<HostViewCheckDeps> = {},
  files: Record<string, string> = {},
): HostViewCheckDeps {
  const texts: Record<string, string> = {
    '/host/proc/sys/kernel/hostname': 'build-host\n',
    ...files,
  };
  return {
    env: { AGENT_RUNTIME: 'docker' },
    exists: () => false,
    readText: async (path) => {
      const text = texts[path];
      if (text === undefined)
        throw Object.assign(new Error('no'), { code: 'ENOENT' });
      return text;
    },
    // The host's procfs resolves `self` to the host's PID for this process.
    readlink: async () => '48213',
    stat: async (path) =>
      path === '/'
        ? { dev: 1, isDirectory: true }
        : path.startsWith('/host/fs/')
          ? { dev: 7, isDirectory: true }
          : Promise.reject(
              Object.assign(new Error('gone'), { code: 'ENOENT' }),
            ),
    hostname: () => 'build-host',
    pid: 1,
    ...over,
  };
}
const good = hostViewFromEnv(
  {
    AGENT_HOST_PROC: '/host/proc',
    AGENT_HOST_OS_RELEASE: '/host/etc/os-release',
    AGENT_DISK_PATHS: '/=/host/fs/root',
  },
  true,
);

describe('detectContainer', () => {
  it('knows our image, Docker and Podman', () => {
    expect(
      detectContainer({
        env: { AGENT_RUNTIME: 'docker' },
        exists: () => false,
      }),
    ).toBe(true);
    expect(
      detectContainer({ env: {}, exists: (p) => p === '/.dockerenv' }),
    ).toBe(true);
    expect(
      detectContainer({ env: {}, exists: (p) => p === '/run/.containerenv' }),
    ).toBe(true);
  });
  it('is false on a native host', () => {
    expect(detectContainer({ env: {}, exists: () => false })).toBe(false);
  });
});

describe('checkHostView', () => {
  it('passes a correctly configured container without a problem or a warning', async () => {
    expect(await checkHostView(good, deps())).toEqual({
      inContainer: true,
      problems: [],
      warnings: [],
    });
  });
  it('checks nothing on a native host', async () => {
    const native = hostViewFromEnv({}, false);
    const report = await checkHostView(
      native,
      deps({ env: {}, exists: () => false }),
    );
    expect(report).toEqual({ inContainer: false, problems: [], warnings: [] });
  });
  it('refuses a container that has no host /proc configured', async () => {
    const view = hostViewFromEnv({}, true);
    const report = await checkHostView(view, deps());
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toContain('AGENT_HOST_PROC');
  });
  it("refuses a procfs root that is the container's own (it shows this process with its container PID)", async () => {
    const report = await checkHostView(
      good,
      deps({ readlink: async () => '1' }),
    );
    expect(report.problems.join('\n')).toContain(
      "shows this container's own processes",
    );
  });
  it('accepts a host procfs even when the agent shares the host PID namespace (a large PID)', async () => {
    const report = await checkHostView(
      good,
      deps({ pid: 48213, readlink: async () => '48213' }),
    );
    expect(report.problems).toEqual([]);
  });
  it('refuses when the procfs root cannot be read', async () => {
    const report = await checkHostView(
      good,
      deps({
        readlink: async () => {
          throw new Error('nope');
        },
      }),
    );
    expect(report.problems.join('\n')).toContain('cannot be read');
  });
  it('refuses a container that is not on the host network namespace (its name is the container id)', async () => {
    const report = await checkHostView(
      good,
      deps({ hostname: () => '4f1c2a9b7e0d' }),
    );
    const text = report.problems.join('\n');
    expect(text).toContain('not on the host network namespace');
    expect(text).toContain('network_mode: host');
  });
  it('refuses when the host name cannot be read from the host procfs', async () => {
    const report = await checkHostView(
      good,
      deps({}, { '/host/proc/sys/kernel/hostname': '' }),
    );
    // An empty name gives nothing to compare; the read itself works, so it is not a problem on its own.
    expect(report.problems).toEqual([]);
    const missing = deps();
    const failing = {
      ...missing,
      readText: async () => {
        throw new Error('no');
      },
    };
    expect((await checkHostView(good, failing)).problems.join('\n')).toContain(
      'host name cannot be read',
    );
  });
  it("refuses a disk path that is part of the container's own file system", async () => {
    const report = await checkHostView(
      good,
      deps({ stat: async () => ({ dev: 1, isDirectory: true }) }),
    );
    expect(report.problems.join('\n')).toContain(
      "part of the container's own file system",
    );
  });
  it('refuses a disk path that does not exist or is not a directory', async () => {
    const view = hostViewFromEnv(
      {
        AGENT_HOST_PROC: '/host/proc',
        AGENT_DISK_PATHS: '/=/host/fs/root,/x=/other',
      },
      true,
    );
    const missing = await checkHostView(view, deps());
    expect(missing.problems.join('\n')).toContain('/other does not exist');
    const file = await checkHostView(
      good,
      deps({
        stat: async (p) =>
          p === '/'
            ? { dev: 1, isDirectory: true }
            : { dev: 7, isDirectory: false },
      }),
    );
    expect(file.problems.join('\n')).toContain('is not a directory');
  });
  it('warns, without refusing, when no volumes or no OS file are configured', async () => {
    const view = hostViewFromEnv({ AGENT_HOST_PROC: '/host/proc' }, true);
    const report = await checkHostView(view, deps());
    expect(report.problems).toEqual([]);
    expect(report.warnings).toHaveLength(2);
  });
  it('lists every problem at once', async () => {
    const report = await checkHostView(
      good,
      deps({
        readlink: async () => '1',
        hostname: () => 'abc',
        stat: async () => ({ dev: 1, isDirectory: true }),
      }),
    );
    expect(report.problems.length).toBeGreaterThanOrEqual(3);
  });
});

describe('assertHostView', () => {
  it('throws one error naming the problems, and returns the warnings otherwise', async () => {
    await expect(
      assertHostView(hostViewFromEnv({}, true), deps()),
    ).rejects.toThrow(/would report the container instead of the host/);
    const view = hostViewFromEnv({ AGENT_HOST_PROC: '/host/proc' }, true);
    expect(await assertHostView(view, deps())).toHaveLength(2);
  });
});
