import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkReleaseVersion,
  extractNotes,
  imageTags,
  isVersion,
  nextVersion,
  parseTag,
} from './release-lib.mjs';

describe('parseTag', () => {
  it('reads release tags and prereleases', () => {
    assert.deepEqual(parseTag('v1.2.3'), {
      version: '1.2.3',
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: null,
    });
    assert.equal(parseTag('v1.0.0-rc.1').prerelease, 'rc.1');
  });
  it('refuses anything else', () => {
    for (const bad of [
      '1.2.3',
      'v1.2',
      'v01.2.3',
      'v1.2.3-x',
      'v1.2.3-rc',
      'latest',
      '',
      'v1.2.3+build',
      'vv1.2.3',
    ]) {
      assert.equal(parseTag(bad), null, bad);
    }
  });
  it('isVersion matches the same grammar without the v', () => {
    assert.equal(isVersion('1.2.3'), true);
    assert.equal(isVersion('v1.2.3'), false);
  });
});

describe('checkReleaseVersion', () => {
  const ok = { agentPackageVersion: '1.2.3', agentSourceVersion: '1.2.3' };
  it('is quiet when the files say the version of the tag', () => {
    assert.deepEqual(checkReleaseVersion('v1.2.3', ok), []);
  });
  it('names each file that disagrees, and a tag that is not a version', () => {
    const p = checkReleaseVersion('v1.2.4', ok).join('\n');
    assert.match(p, /package.json says 1.2.3, the tag says 1.2.4/);
    assert.match(p, /version.ts says 1.2.3/);
    assert.match(
      checkReleaseVersion('latest', ok).join('\n'),
      /not a release tag/,
    );
  });
});

describe('extractNotes', () => {
  const text =
    '# Changelog\n\n## [Unreleased]\n\n- later\n\n## [1.2.3] - 2026-12-06\n\n### Added\n- a\n- b\n\n## [1.2.2]\n\n- old\n';
  it('returns the section of a version without the next one', () => {
    assert.equal(extractNotes(text, '1.2.3'), '### Added\n- a\n- b');
    assert.equal(extractNotes(text, '1.2.2'), '- old');
  });
  it('is null for a missing or empty section', () => {
    assert.equal(extractNotes(text, '9.9.9'), null);
    assert.equal(
      extractNotes('## [1.0.0]\n\n## [0.9.0]\n- x\n', '1.0.0'),
      null,
    );
  });
  it('does not match a version that only starts the same (1.2.3 vs 1.2.30)', () => {
    assert.equal(extractNotes('## [1.2.30]\n- x\n', '1.2.3'), null);
  });
});

describe('nextVersion and imageTags', () => {
  it('bumps major, minor and patch and refuses a prerelease or a bad bump', () => {
    assert.equal(nextVersion('1.2.3', 'patch'), '1.2.4');
    assert.equal(nextVersion('1.2.3', 'minor'), '1.3.0');
    assert.equal(nextVersion('1.2.3', 'major'), '2.0.0');
    assert.throws(() => nextVersion('1.2.3-rc.1', 'patch'), /cannot bump/);
    assert.throws(() => nextVersion('1.2.3', 'big'), /major, minor or patch/);
  });
  it('tags an image with the version and the commit, lowercase owner, never latest', () => {
    const tags = imageTags(
      'Some-Owner',
      'smd-api',
      '1.2.3',
      'ABCDEF'.toLowerCase() + '1234567890ab',
    );
    assert.deepEqual(tags, [
      'ghcr.io/some-owner/smd-api:1.2.3',
      'ghcr.io/some-owner/smd-api:sha-abcdef123456',
    ]);
    assert.ok(tags.every((t) => !t.endsWith(':latest')));
    assert.throws(() => imageTags('o', 'n', '1.0.0', 'xyz'), /hex commit/);
  });
});
