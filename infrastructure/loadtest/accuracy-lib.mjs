// The pure parts of the accuracy check (E11-6): comparing what the agent reports with what the operating system says.

/** True when `actual` is within `percent` percent of `expected` (both finite numbers, expected not 0). */
export function withinPercent(actual, expected, percent) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || expected === 0)
    return false;
  return Math.abs(actual - expected) / Math.abs(expected) <= percent / 100;
}

/**
 * Compares the agent's host identity (from `agent diagnostics`) with the operating system's own values. Each row is
 * `{ name, status: 'pass' | 'fail' | 'skipped', agent, os, note }`. A value the agent could not report is a failure
 * of that row, never a pass; a value the check cannot read from the OS is skipped, never assumed.
 */
export function compareIdentity(agent, os, tolerance = {}) {
  const ramPct = tolerance.ramPercent ?? 1;
  const procPct = tolerance.processPercent ?? 25;
  const rows = [];
  const add = (name, status, a, o, note = '') =>
    rows.push({ name, status, agent: a, os: o, note });

  if (agent.hostname === null || agent.hostname === undefined)
    add('host name', 'fail', null, os.hostname, 'the agent did not report it');
  else
    add(
      'host name',
      agent.hostname === os.hostname ? 'pass' : 'fail',
      agent.hostname,
      os.hostname,
    );

  if (agent.cpu_logical_cores == null)
    add(
      'logical CPU cores',
      'fail',
      null,
      os.cpuCores,
      'the agent did not report it',
    );
  else
    add(
      'logical CPU cores',
      agent.cpu_logical_cores === os.cpuCores ? 'pass' : 'fail',
      agent.cpu_logical_cores,
      os.cpuCores,
    );

  if (agent.ram_total_bytes == null)
    add(
      'RAM total',
      'fail',
      null,
      os.ramTotalBytes,
      'the agent did not report it',
    );
  else
    add(
      'RAM total',
      withinPercent(agent.ram_total_bytes, os.ramTotalBytes, ramPct)
        ? 'pass'
        : 'fail',
      agent.ram_total_bytes,
      os.ramTotalBytes,
      `within ${ramPct}%`,
    );

  if (os.processCount == null)
    add(
      'process count',
      'skipped',
      agent.process_count,
      null,
      'the OS count could not be read here',
    );
  else if (agent.process_count == null)
    add(
      'process count',
      'fail',
      null,
      os.processCount,
      'the agent did not report it',
    );
  else
    add(
      'process count',
      withinPercent(agent.process_count, os.processCount, procPct)
        ? 'pass'
        : 'fail',
      agent.process_count,
      os.processCount,
      `within ${procPct}% (processes start and stop)`,
    );

  if (os.osVersion == null)
    add(
      'OS version',
      'skipped',
      agent.os_version,
      null,
      'not compared on this platform',
    );
  else if (agent.os_version == null)
    add(
      'OS version',
      'fail',
      null,
      os.osVersion,
      'the agent did not report it',
    );
  else
    add(
      'OS version',
      agent.os_version === os.osVersion ? 'pass' : 'fail',
      agent.os_version,
      os.osVersion,
    );

  if (os.primaryIp == null)
    add(
      'primary IPv4',
      'skipped',
      agent.primaryIp ?? null,
      null,
      'the OS address could not be determined here',
    );
  else
    add(
      'primary IPv4',
      agent.primaryIp === os.primaryIp ? 'pass' : 'fail',
      agent.primaryIp ?? null,
      os.primaryIp,
    );
  return rows;
}

export function formatRows(rows) {
  return rows
    .map(
      (r) =>
        `  ${r.status.toUpperCase().padEnd(7)} ${r.name.padEnd(18)} agent=${r.agent}  os=${r.os}${r.note ? `  (${r.note})` : ''}`,
    )
    .join('\n');
}

/** Exit code of the check: 1 when any row failed, 0 otherwise (skipped rows are listed, not hidden). */
export function verdict(rows) {
  return rows.some((r) => r.status === 'fail') ? 1 : 0;
}
