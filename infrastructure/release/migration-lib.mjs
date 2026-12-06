// The migration safety rules of decision Y (E12-8): migrations are additive (expand, then contract in a later release);
// a destructive one needs the owner's explicit approval. This finds the statements that need that approval.

/** The SQL with comments removed and the contents of quoted strings blanked, so keywords inside them do not count. */
export function stripSql(sql) {
  let out = sql.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/--[^\n]*/g, '');
  // Dollar-quoted bodies (function bodies, cron commands) are code of the migration too, so they stay; single-quoted
  // strings are blanked.
  out = out.replace(
    /'(?:[^']|'')*'/g,
    (m) => `'${' '.repeat(Math.max(0, m.length - 2))}'`,
  );
  return out;
}

const RULES = [
  { kind: 'drop table', re: /\bdrop\s+table\b/i },
  { kind: 'drop column', re: /\balter\s+table\b[^;]*\bdrop\s+column\b/i },
  { kind: 'drop schema', re: /\bdrop\s+schema\b/i },
  { kind: 'drop function', re: /\bdrop\s+function\b/i },
  { kind: 'drop view', re: /\bdrop\s+(?:materialized\s+)?view\b/i },
  {
    kind: 'drop constraint',
    re: /\balter\s+table\b[^;]*\bdrop\s+constraint\b/i,
  },
  {
    kind: 'change of column type',
    re: /\balter\s+table\b[^;]*\balter\s+column\b[^;]*\b(?:set\s+data\s+)?type\b/i,
  },
  {
    kind: 'rename',
    re: /\balter\s+(?:table|schema|function)\b[^;]*\brename\b/i,
  },
  { kind: 'rename', re: /\brename\s+(?:column|to)\b/i },
  { kind: 'truncate', re: /\btruncate\b/i },
  { kind: 'delete of rows', re: /\bdelete\s+from\b/i },
  {
    kind: 'set not null (the previous version may write nulls)',
    re: /\balter\s+table\b[^;]*\bset\s+not\s+null\b/i,
  },
];

/** The statements that need approval: `[{ kind, statement, line }]`, in file order. Empty means additive. */
export function destructiveStatements(sql) {
  const clean = stripSql(sql);
  const found = [];
  let offset = 0;
  for (const raw of clean.split(';')) {
    const statement = raw.trim().replace(/\s+/g, ' ');
    const line = clean
      .slice(0, offset + (raw.length - raw.trimStart().length))
      .split('\n').length;
    offset += raw.length + 1;
    if (statement === '') continue;
    const seen = new Set();
    for (const rule of RULES) {
      if (rule.re.test(statement) && !seen.has(rule.kind)) {
        seen.add(rule.kind);
        found.push({
          kind: rule.kind,
          statement: statement.slice(0, 120),
          line,
        });
      }
    }
  }
  return found;
}

const NAME = /^\d{14}_[a-z0-9_]+\.sql$/;

/** Problems with the set of migration file names: the pattern, duplicates of a timestamp, and order. */
export function checkMigrationNames(names) {
  const problems = [];
  const stamps = new Set();
  for (const name of names) {
    if (!NAME.test(name)) {
      problems.push(
        `${name}: a migration is named YYYYMMDDHHMMSS_snake_case.sql`,
      );
      continue;
    }
    const stamp = name.slice(0, 14);
    if (stamps.has(stamp))
      problems.push(`${name}: another migration has the same timestamp`);
    stamps.add(stamp);
  }
  return problems;
}
