// Versioning and release rules (E12-4, E12-5, E12-6, decision Y): a release is the tag vX.Y.Z on main, one version for
// the whole product, taken from the tag and checked against the agent's version. Pure functions; the scripts read files.

const TAG =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:rc|beta|alpha)\.(?:0|[1-9]\d*)))?$/;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:rc|beta|alpha)\.(?:0|[1-9]\d*)))?$/;

/** `v1.2.3` or `v1.2.3-rc.1` to `{ version, major, minor, patch, prerelease }`, or null when it is not a release tag. */
export function parseTag(tag) {
  const m = TAG.exec(tag);
  if (!m) return null;
  return {
    version: tag.slice(1),
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

export function isVersion(text) {
  return VERSION.test(text);
}

/** Problems that must stop a release: the tag is not a version, or the versions in the files do not equal it. */
export function checkReleaseVersion(
  tag,
  { agentPackageVersion, agentSourceVersion },
) {
  const problems = [];
  const parsed = parseTag(tag);
  if (!parsed) {
    problems.push(
      `"${tag}" is not a release tag (expected vMAJOR.MINOR.PATCH, optionally -rc.N, -beta.N or -alpha.N)`,
    );
    return problems;
  }
  if (agentPackageVersion !== parsed.version) {
    problems.push(
      `apps/agent/package.json says ${agentPackageVersion}, the tag says ${parsed.version}: bump the version in a pull request first`,
    );
  }
  if (agentSourceVersion !== parsed.version) {
    problems.push(
      `apps/agent/src/version.ts says ${agentSourceVersion}, the tag says ${parsed.version}`,
    );
  }
  return problems;
}

/** The text of the `## [version]` section of a Keep a Changelog file, or null when there is none or it is empty. */
export function extractNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) =>
    new RegExp(`^##\\s+\\[?${version.replaceAll('.', '\\.')}\\]?(\\s|$)`).test(
      l,
    ),
  );
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
  return body === '' ? null : body;
}

/** The next version after `current` for a bump of `major`, `minor` or `patch` (no prerelease handling: set it by hand). */
export function nextVersion(current, bump) {
  const m = VERSION.exec(current);
  if (!m || m[4]) throw new Error(`cannot bump "${current}"`);
  let [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (bump === 'major') [major, minor, patch] = [major + 1, 0, 0];
  else if (bump === 'minor') [minor, patch] = [minor + 1, 0];
  else if (bump === 'patch') patch += 1;
  else throw new Error(`bump must be major, minor or patch, not "${bump}"`);
  return `${major}.${minor}.${patch}`;
}

/** The registry tags of one image of a release: the version and the commit, never `latest`. */
export function imageTags(owner, name, version, sha) {
  if (!/^[0-9a-f]{7,40}$/.test(sha))
    throw new Error('sha must be a hex commit id');
  const base = `ghcr.io/${owner.toLowerCase()}/${name}`;
  return [`${base}:${version}`, `${base}:sha-${sha.slice(0, 12)}`];
}
