const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/^eyJ/, 'looks like a JWT'],
  [/^(sk|pk|sb|ghp|gho|ghs|xox[abp])[_-]/i, 'looks like an API token prefix'],
  [/[A-Za-z0-9+/_-]{32,}/, 'looks like a long random token'],
];

/**
 * Returns problems found in an .env.example file's content.
 * Messages name the variable and line, never the value.
 */
export function findEnvExampleProblems(content: string): string[] {
  const problems: string[] = [];
  content.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      problems.push(`line ${index + 1}: not a KEY=VALUE line`);
      return;
    }
    const key = trimmed.slice(0, eq);
    const rawValue = trimmed.slice(eq + 1);
    const value = rawValue.trim().replace(/^(["'])(.*)\1$/, '$2');
    if (/\s#/.test(rawValue)) {
      problems.push(
        `line ${index + 1} (${key}): inline comment; put comments on their own line`,
      );
    }
    for (const [pattern, reason] of SECRET_PATTERNS) {
      if (pattern.test(value)) {
        problems.push(`line ${index + 1} (${key}): value ${reason}`);
        break;
      }
    }
  });
  return problems;
}
