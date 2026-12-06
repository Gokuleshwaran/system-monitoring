// The pure parts of the failure and recovery scenarios (E11-5): what to stop and when, and how to judge the outcome.

export const SCENARIOS = {
  'api-down': {
    service: 'api',
    description: 'The API stops for a while and starts again',
  },
  'proxy-restart': {
    service: 'proxy',
    description:
      'The reverse proxy (every route to the API) is unreachable for a while',
  },
  'worker-kill': {
    service: 'worker',
    description:
      'The evaluation worker is killed; the restart policy brings it back',
  },
  'db-down': {
    service: null,
    description: 'The database stops for a while and starts again',
  },
};

/**
 * The timeline of one scenario: when to take the component down and when to bring it back. Times are seconds from
 * the start of the simulated traffic.
 */
export function scenarioPlan(
  name,
  { startAfterSeconds = 30, outageSeconds = 30, dbContainer } = {},
) {
  const scenario = SCENARIOS[name];
  if (!scenario)
    throw new Error(
      `unknown scenario ${name}; known: ${Object.keys(SCENARIOS).join(', ')}`,
    );
  if (name === 'db-down' && !dbContainer)
    throw new Error(
      'db-down needs --db-container (the name of the database container)',
    );
  const target = scenario.service ?? dbContainer;
  const compose = scenario.service !== null;
  const down = name === 'worker-kill' ? ['kill', target] : ['stop', target];
  return {
    name,
    description: scenario.description,
    target,
    compose,
    actions: [
      { atSeconds: startAfterSeconds, verb: down[0], args: down },
      // The worker comes back by itself (restart policy); everything else is started on purpose.
      ...(name === 'worker-kill'
        ? []
        : [
            {
              atSeconds: startAfterSeconds + outageSeconds,
              verb: 'start',
              args: ['start', target],
            },
          ]),
    ],
    minimumRunSeconds: startAfterSeconds + outageSeconds + 30,
  };
}

/** Problems found in a simulator report after a scenario: an empty list means the system recovered cleanly. */
export function judgeRecovery(report, { readyAfter, extra = [] }) {
  const problems = [];
  if (report.unexpected_failures > 0) {
    problems.push(
      `${report.unexpected_failures} unexpected failures (not transient, not caused on purpose)`,
    );
  }
  for (const kind of ['fast', 'slow', 'devices', 'snapshots']) {
    const sent = report.samples.sent[kind];
    const accepted = report.samples.accepted[kind];
    if (accepted < sent)
      problems.push(
        `${kind}: ${sent - accepted} of ${sent} samples never reached the database (data lost or still queued)`,
      );
    if (accepted > sent)
      problems.push(
        `${kind}: the server accepted ${accepted} but only ${sent} were generated`,
      );
  }
  if (!readyAfter)
    problems.push('the API did not become ready again after the scenario');
  return [...problems, ...extra];
}
