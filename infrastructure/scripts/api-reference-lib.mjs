// Renders the API reference from the contract surface (E12-14, decision Y): the reference is generated, never hand-written,
// and CI fails when the committed file differs from what the contracts produce.

const fieldList = (map) => {
  const entries = Object.entries(map ?? {});
  if (entries.length === 0) return '_none_';
  return entries
    .map(
      ([name, info]) =>
        `\`${name}\`: ${info.type.replaceAll('|', ' or ')}${info.required ? '' : ' (optional)'}`,
    )
    .join('<br>');
};

const GROUPS = [
  ['H', 'Health'],
  ['A', 'Agent endpoints'],
  ['M', 'Administration (admin role)'],
  ['D', 'Dashboard reads'],
  ['S', 'Settings'],
];

/** The Markdown of the reference: endpoints by group, then the error catalog. */
export function renderReference(surface, errorCatalog) {
  const out = [];
  out.push('# API reference');
  out.push('');
  out.push(
    '**Generated** from the contracts in `packages/api-contracts` by `pnpm docs:api`; do not edit by hand. CI fails when this file is not what the contracts produce. The rules, examples and design notes are in [contracts.md](contracts.md); versioning in [versioning-policy.md](versioning-policy.md).',
  );
  out.push('');
  out.push(
    `Base path: \`${surface.api_base_path}\`. Errors are RFC 9457 \`application/problem+json\` with a request id. Field types are the wire types; "(optional)" means the field may be absent.`,
  );
  out.push('');
  const byId = [...surface.contracts];
  for (const [prefix, title] of GROUPS) {
    const rows = byId.filter(
      (c) =>
        c.id.startsWith(prefix) &&
        (prefix !== 'S' || /^S\d/.test(c.id)) &&
        (prefix !== 'D' || /^D\d/.test(c.id)) &&
        (prefix !== 'A' || /^A\d/.test(c.id)) &&
        (prefix !== 'M' || /^M\d/.test(c.id)) &&
        (prefix !== 'H' || /^H\d/.test(c.id)),
    );
    if (rows.length === 0) continue;
    out.push(`## ${title}`);
    out.push('');
    out.push(
      '| Id | Method and path | Authentication | Roles | Request | Response |',
    );
    out.push(
      '| -- | --------------- | -------------- | ----- | ------- | -------- |',
    );
    for (const c of rows) {
      out.push(
        `| ${c.id} | \`${c.method} ${c.path}\` | ${c.auth} | ${c.roles.length ? c.roles.join(', ') : 'any'} | ${fieldList(c.request)} | ${fieldList(c.response)} |`,
      );
    }
    out.push('');
  }
  const known = new Set(GROUPS.map(([p]) => p));
  const others = byId.filter((c) => !known.has(c.id[0]));
  if (others.length > 0) {
    out.push('## Other');
    out.push('');
    out.push(
      '| Id | Method and path | Authentication | Roles | Request | Response |',
    );
    out.push(
      '| -- | --------------- | -------------- | ----- | ------- | -------- |',
    );
    for (const c of others)
      out.push(
        `| ${c.id} | \`${c.method} ${c.path}\` | ${c.auth} | ${c.roles.length ? c.roles.join(', ') : 'any'} | ${fieldList(c.request)} | ${fieldList(c.response)} |`,
      );
    out.push('');
  }
  out.push('## Error catalog');
  out.push('');
  out.push('| Code | HTTP | Retry | Title | Detail |');
  out.push('| ---- | ---- | ----- | ----- | ------ |');
  for (const [code, e] of Object.entries(errorCatalog).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    out.push(
      `| \`${code}\` | ${e.status} | ${e.retryable ? 'yes' : 'no'} | ${e.title} | ${e.detail.replaceAll('|', '/')} |`,
    );
  }
  out.push('');
  return out.join('\n');
}
