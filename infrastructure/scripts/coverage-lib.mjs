// The coverage gate of decision X (E12-2): at least a stated share of lines on the critical modules, tracked and not
// gated elsewhere. Pure functions, so the rule is a unit test; `coverage-report.mjs` reads the files and prints.

/** Sums lines for the files of a workspace whose path starts with one of the prefixes (paths relative to the workspace). */
export function moduleLines(summary, prefixes, root) {
  let total = 0;
  let covered = 0;
  let files = 0;
  for (const [file, data] of Object.entries(summary)) {
    if (file === 'total') continue;
    const normalized = file.replaceAll('\\', '/');
    const rel = normalized.startsWith(root)
      ? normalized.slice(root.length).replace(/^\//, '')
      : normalized;
    if (
      !prefixes.some(
        (p) =>
          rel === p ||
          rel.startsWith(p.endsWith('/') ? p : `${p}/`) ||
          rel === p,
      )
    )
      continue;
    // The test files themselves are not production code.
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(rel)) continue;
    total += data.lines.total;
    covered += data.lines.covered;
    files += 1;
  }
  return {
    total,
    covered,
    files,
    pct: total === 0 ? null : (covered / total) * 100,
  };
}

/**
 * Judges the gates. `summaries` maps a workspace name to `{ root, summary }`. A gate with no matching files, or a
 * workspace whose summary is missing, FAILS: a gate that measures nothing must never pass silently.
 */
export function evaluateGates(summaries, gates) {
  return gates.map((gate) => {
    const entry = summaries[gate.workspace];
    if (!entry)
      return {
        gate,
        status: 'fail',
        pct: null,
        files: 0,
        note: `no coverage summary for ${gate.workspace}`,
      };
    const result = moduleLines(entry.summary, gate.include, entry.root);
    if (result.files === 0 || result.pct === null) {
      return {
        gate,
        status: 'fail',
        pct: null,
        files: 0,
        note: 'no file matched (a gate that measures nothing fails)',
      };
    }
    const ok = result.pct + 1e-9 >= gate.minLines;
    return {
      gate,
      status: ok ? 'pass' : 'fail',
      pct: Math.round(result.pct * 10) / 10,
      files: result.files,
      note: ok ? '' : `below ${gate.minLines}%`,
    };
  });
}

export function formatTable(results) {
  const lines = [
    '| Module | Workspace | Files | Lines | Gate | Result |',
    '| --- | --- | ---: | ---: | ---: | --- |',
  ];
  for (const r of results) {
    lines.push(
      `| ${r.gate.name} | ${r.gate.workspace} | ${r.files} | ${r.pct === null ? 'n/a' : `${r.pct}%`} | ${r.gate.minLines}% | ${r.status}${r.note ? ` (${r.note})` : ''} |`,
    );
  }
  return lines.join('\n');
}
