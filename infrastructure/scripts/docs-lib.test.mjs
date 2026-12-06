import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  brokenLinks,
  relativeLinks,
  scanForSecrets,
  tablesInMigrations,
  undocumentedTables,
} from './docs-lib.mjs';

describe('relativeLinks and brokenLinks', () => {
  it('finds relative links and skips URLs, anchors, mail and code', () => {
    const md =
      'See [a](a.md), [b](../x/b.md#part), [web](https://example.test/x), [top](#top), [m](mailto:a@example.test).\n`[no](code.md)`\n```\n[no](fence.md)\n```\n';
    assert.deepEqual(relativeLinks(md), ['a.md', '../x/b.md']);
  });
  it('reports a link whose target does not exist, resolving from the file folder, and accepts a missing .md extension', () => {
    const present = new Set(['docs/a.md', 'docs/x/b.md']);
    const exists = (p) => present.has(p);
    assert.deepEqual(
      brokenLinks(
        'docs/guides/g.md',
        '[a](../a.md) [b](../x/b.md) [c](../missing.md)',
        exists,
      ),
      ['../missing.md'],
    );
    assert.deepEqual(brokenLinks('docs/g.md', '[a](a)', exists), []);
  });
});

describe('scanForSecrets', () => {
  it('flags a private key, a token, a JWT and a connection string with a real password', () => {
    const kinds = (s) =>
      scanForSecrets(s)
        .map((f) => f.kind)
        .join(',');
    assert.match(kinds('-----BEGIN PRIVATE KEY-----'), /private key/);
    assert.match(kinds('smdt_' + 'a'.repeat(43)), /token or credential/);
    assert.match(
      kinds('eyJhbGciOiJIUzI1NiJ9abcdef.eyJzdWIiOiIxMjM0NTY3ODkw.abcdefghijk'),
      /JWT/,
    );
    assert.match(
      kinds('postgresql://user:Sup3rSecretPw@db.example.test:6543/db'),
      /connection string/,
    );
  });
  it('lets placeholders, development passwords and short prefixes through', () => {
    assert.deepEqual(
      scanForSecrets(
        'postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres',
      ),
      [],
    );
    assert.deepEqual(
      scanForSecrets(
        'postgresql://user:<password>@host/db and postgres://u:x@h/d',
      ),
      [],
    );
    assert.deepEqual(
      scanForSecrets('tokens start with smdt_ and credentials with smdc_'),
      [],
    );
  });
  it('flags a public address and a real e-mail, allows documentation, private and malformed or multicast examples', () => {
    assert.match(
      scanForSecrets('server 93.184.216.34 here')[0].kind,
      /outside/,
    );
    assert.match(
      scanForSecrets('write to person@company.com')[0].kind,
      /e-mail/,
    );
    for (const ok of [
      '192.0.2.10',
      '198.51.100.7',
      '10.0.0.5',
      '192.168.1.1',
      '224.0.0.0',
      '010.000.000.005',
      '300.1.1.1',
      'admin@example.test',
    ]) {
      assert.deepEqual(scanForSecrets(ok), [], ok);
    }
  });
  it('reports the line number', () => {
    assert.equal(scanForSecrets('ok\nok\n93.184.216.34')[0].line, 3);
  });
});

describe('tables and the data dictionary', () => {
  it('lists created tables once, lowercase and without the schema', () => {
    const sql = [
      'create table app.machines (id int);',
      'CREATE TABLE IF NOT EXISTS app.agents (a int); create table app.machines (x int);',
    ];
    assert.deepEqual(tablesInMigrations(sql), ['agents', 'machines']);
  });
  it('names a table missing from the dictionary and ignores partition children', () => {
    assert.deepEqual(
      undocumentedTables(
        ['machines', 'agents', 'metric_samples_fast_2026_12'],
        '| machines | ... |',
      ),
      ['agents'],
    );
  });
});
