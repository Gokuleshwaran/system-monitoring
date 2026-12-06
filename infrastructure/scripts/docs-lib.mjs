// Documentation checks (E12-14, E12-18): pure functions so every rule is a unit test. `check-docs.mjs` reads the files.
import { posix } from 'node:path';

/** Relative link targets of a Markdown text: `[text](target)` without a scheme, an anchor-only link or a mailto. */
export function relativeLinks(markdown) {
  const withoutCode = markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '');
  const links = [];
  for (const m of withoutCode.matchAll(
    /\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
  )) {
    const target = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    links.push(target.split('#')[0]);
  }
  return links.filter((l) => l !== '');
}

/** Broken relative links of one file: `exists(path)` tells whether a repository path exists. `file` is repo-relative. */
export function brokenLinks(file, markdown, exists) {
  const dir = posix.dirname(file);
  return relativeLinks(markdown)
    .map((target) => ({
      target,
      resolved: posix.normalize(posix.join(dir, decodeURIComponent(target))),
    }))
    .filter(({ resolved }) => !exists(resolved) && !exists(`${resolved}.md`))
    .map(({ target }) => target);
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const SAFE_IPV4_PREFIXES = [
  '192.0.2.',
  '198.51.100.',
  '203.0.113.',
  '10.',
  '192.168.',
  '172.',
  '127.',
  '0.0.0.',
  '169.254.',
  '255.',
  '1.1.1.1',
  '8.8.8.8',
];

/**
 * Things that must not be in documentation: a private key, a token or credential shaped value, a JWT, a connection string
 * with a password, an address outside the documentation and private ranges, an e-mail address not at example.test.
 * Returns `[{ line, kind }]`.
 */
export function scanForSecrets(markdown) {
  const found = [];
  const lines = markdown.split(/\r?\n/);
  lines.forEach((line, i) => {
    const n = i + 1;
    if (/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/.test(line))
      found.push({ line: n, kind: 'private key' });
    if (/\bsm[dc][tc]_[A-Za-z0-9_-]{30,}/.test(line))
      found.push({ line: n, kind: 'enrollment token or credential value' });
    if (
      /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/.test(
        line,
      )
    )
      found.push({ line: n, kind: 'JWT' });
    if (
      /postgres(?:ql)?:\/\/[^:\s/<>]+:(?!x\b|password\b|<|\*|\$\{)[^@\s<>]{6,}@/.test(
        line,
      )
    )
      if (
        /postgres(?:ql)?:\/\/[^:\s/<>]+:(?!x\b|password\b|<|\*|\$\{|[^@\s]*dev_only|[^@\s]*example)[^@\s<>]{6,}@/.test(
          line,
        )
      )
        found.push({ line: n, kind: 'connection string with a password' });
    for (const ip of line.match(IPV4) ?? []) {
      const octets = ip.split('.');
      if (octets.some((o) => Number(o) > 255)) continue;
      // A leading zero is the malformed spelling the validation rules talk about, not an address.
      if (octets.some((o) => o.length > 1 && o.startsWith('0'))) continue;
      // From 224 up is multicast, reserved or broadcast: never a real host.
      if (Number(octets[0]) >= 224) continue;
      if (SAFE_IPV4_PREFIXES.some((p) => ip.startsWith(p))) continue;
      found.push({
        line: n,
        kind: `address ${ip} is outside the documentation and private ranges`,
      });
    }
    for (const mail of line.match(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    ) ?? []) {
      if (
        !/@example\.(test|com|org)$/.test(mail) &&
        !/^(noreply|git)@/.test(mail)
      )
        found.push({ line: n, kind: `e-mail address ${mail}` });
    }
  });
  // De-duplicate identical findings on the same line.
  return [...new Map(found.map((f) => [`${f.line}:${f.kind}`, f])).values()];
}

/** Table names created by migrations (`create table app.name` or `create table schema.name`), lowercase, no schema. */
export function tablesInMigrations(sqlTexts) {
  const names = new Set();
  for (const sql of sqlTexts) {
    for (const m of sql.matchAll(
      /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:app\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi,
    ))
      names.add(m[1].toLowerCase());
  }
  return [...names].sort();
}

/** Tables that are in the migrations but not mentioned in the data dictionary text. Partition children are ignored. */
export function undocumentedTables(tables, dictionary) {
  const text = dictionary.toLowerCase();
  return tables.filter((t) => !/_\d{4}_?\d{2}/.test(t) && !text.includes(t));
}
