import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkMigrationNames,
  destructiveStatements,
  stripSql,
} from './migration-lib.mjs';

const kinds = (sql) => destructiveStatements(sql).map((s) => s.kind);

describe('stripSql', () => {
  it('removes comments and blanks single-quoted strings', () => {
    const out = stripSql(
      "select 1; -- drop table x\n/* truncate y */ select 'drop table z';",
    );
    assert.ok(!/drop|truncate/i.test(out));
  });
});

describe('destructiveStatements', () => {
  it('lets additive changes through', () => {
    const sql = `
      create table app.t (id int primary key);
      alter table app.t add column note text;
      create index concurrently t_note on app.t (note);
      create or replace function app.f() returns int language sql as $$ select 1 $$;
      insert into app.t values (1);
      alter table app.t add constraint c check (id > 0);
    `;
    assert.deepEqual(kinds(sql), []);
  });
  it('finds drops, type changes, renames, truncate, delete and set not null', () => {
    assert.deepEqual(kinds('drop table app.t;'), ['drop table']);
    assert.deepEqual(kinds('alter table app.t drop column note;'), [
      'drop column',
    ]);
    assert.deepEqual(kinds('alter table app.t alter column id type bigint;'), [
      'change of column type',
    ]);
    assert.deepEqual(
      kinds('alter table app.t alter column id set data type bigint;'),
      ['change of column type'],
    );
    assert.ok(
      kinds('alter table app.t rename column a to b;').includes('rename'),
    );
    assert.deepEqual(kinds('alter table app.t rename to u;'), ['rename']);
    assert.deepEqual(kinds('truncate app.t;'), ['truncate']);
    assert.deepEqual(kinds('delete from app.t where id = 1;'), [
      'delete of rows',
    ]);
    assert.match(
      kinds('alter table app.t alter column a set not null;')[0],
      /set not null/,
    );
    assert.deepEqual(kinds('drop function app.f();'), ['drop function']);
    assert.deepEqual(kinds('alter table app.t drop constraint c;'), [
      'drop constraint',
    ]);
  });
  it('ignores keywords in comments and strings, and reports the line', () => {
    assert.deepEqual(kinds("-- drop table x\nselect 'truncate';"), []);
    const found = destructiveStatements('select 1;\n\n\ndrop table app.t;');
    assert.equal(found[0].line, 4);
  });
  it('is case insensitive and finds several in one file', () => {
    assert.deepEqual(kinds('DROP TABLE a; Truncate b;'), [
      'drop table',
      'truncate',
    ]);
  });
});

describe('checkMigrationNames', () => {
  it('accepts the pattern and refuses others and duplicate timestamps', () => {
    assert.deepEqual(
      checkMigrationNames([
        '20261201073458_baseline.sql',
        '20261202180835_create_machines.sql',
      ]),
      [],
    );
    assert.match(
      checkMigrationNames(['baseline.sql']).join('\n'),
      /named YYYYMMDDHHMMSS/,
    );
    assert.match(
      checkMigrationNames([
        '20261201073458_a.sql',
        '20261201073458_b.sql',
      ]).join('\n'),
      /same timestamp/,
    );
  });
});
