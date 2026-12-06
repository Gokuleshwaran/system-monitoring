// Tests of the Compose policy check (E10-9). Run with `node --test "infrastructure/scripts/*.test.mjs"`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkCompose } from './check-compose.mjs';

const hardened = {
  read_only: true,
  cap_drop: ['ALL'],
  security_opt: ['no-new-privileges:true'],
};
const good = () => ({
  services: {
    proxy: {
      ...hardened,
      image:
        'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0',
      ports: [{ target: 80, published: '80' }],
      healthcheck: { test: ['CMD', 'caddy', 'validate'] },
      volumes: [
        {
          type: 'bind',
          source: '/srv/Caddyfile',
          target: '/etc/caddy/Caddyfile',
          read_only: true,
        },
      ],
    },
    api: {
      ...hardened,
      image: 'ghcr.io/owner/smd-api:1.0.0',
      environment: {
        DATABASE_URL_FILE: '/run/secrets/database_url',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'public',
      },
    },
    web: { ...hardened, image: 'ghcr.io/owner/smd-web:1.0.0' },
  },
});

describe('checkCompose', () => {
  it('accepts a stack that follows the rules', () => {
    assert.deepEqual(checkCompose(good()), []);
  });
  it('lets only the proxy publish ports', () => {
    const c = good();
    c.services.api.ports = [{ target: 4000, published: '4000' }];
    assert.match(checkCompose(c)[0], /api publishes ports/);
  });
  it('refuses privileged, host namespaces and the host network', () => {
    for (const [key, value] of [
      ['privileged', true],
      ['pid', 'host'],
      ['ipc', 'host'],
      ['network_mode', 'host'],
    ]) {
      const c = good();
      c.services.web[key] = value;
      assert.equal(checkCompose(c).length, 1, key);
    }
  });
  it('requires a read-only root, all capabilities dropped and no-new-privileges', () => {
    for (const mutate of [
      (s) => {
        s.read_only = false;
      },
      (s) => {
        s.cap_drop = [];
      },
      (s) => {
        s.security_opt = [];
      },
    ]) {
      const c = good();
      mutate(
        (c.services.worker = {
          ...hardened,
          image: 'ghcr.io/owner/smd-worker:1',
        }),
      );
      assert.equal(checkCompose(c).length, 1);
    }
  });
  it('refuses added capabilities', () => {
    const c = good();
    c.services.proxy.cap_add = ['NET_BIND_SERVICE'];
    assert.match(checkCompose(c)[0], /adds capabilities/);
  });
  it('refuses the Docker socket, the host root and a writable host mount', () => {
    const c = good();
    c.services.api.volumes = [
      {
        type: 'bind',
        source: '/var/run/docker.sock',
        target: '/s',
        read_only: true,
      },
    ];
    c.services.web.volumes = [{ type: 'bind', source: '/srv/x', target: '/x' }];
    c.services.proxy.volumes = [
      { type: 'bind', source: '/', target: '/h', read_only: true },
    ];
    const text = checkCompose(c).join('\n');
    assert.match(text, /Docker socket/);
    assert.match(text, /writable host mount/);
    assert.match(text, /host root/);
  });
  it('refuses unpinned images and a third-party image without a digest', () => {
    const c = good();
    c.services.api.image = 'ghcr.io/owner/smd-api:latest';
    c.services.web.image = 'ghcr.io/owner/smd-web';
    c.services.proxy.image = 'caddy:2.11.9-alpine';
    const text = checkCompose(c).join('\n');
    assert.match(text, /api uses an unpinned image/);
    assert.match(text, /web uses an unpinned image/);
    assert.match(text, /proxy uses a third-party image without a digest/);
  });
  it('refuses a secret-looking value in the environment but allows _FILE paths and the public anon key', () => {
    const c = good();
    c.services.api.environment = {
      DATABASE_URL: 'postgres://x',
      SUPABASE_JWT_SECRET: 's',
      DATABASE_URL_FILE: '/run/secrets/a',
    };
    const text = checkCompose(c).join('\n');
    assert.match(text, /DATABASE_URL/);
    assert.match(text, /SUPABASE_JWT_SECRET/);
    assert.doesNotMatch(text, /environment: DATABASE_URL_FILE/);
  });
  it('requires a health check for the proxy', () => {
    const c = good();
    delete c.services.proxy.healthcheck;
    assert.match(checkCompose(c)[0], /no health check/);
  });
});
