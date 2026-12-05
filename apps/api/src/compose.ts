// The routes and guards of the API, assembled from their parts (E6-13). `index.ts` runs it with the real database,
// the attack-style security tests run the very same assembly against a local database, so what is tested is what
// is deployed: no test builds its own wiring for the routes that matter.
import type { Guards, RouteDefinition } from './http/routes.js';
import { agentGuard } from './auth/agent-guard.js';
import { enrollmentGuard } from './auth/enrollment-guard.js';
import { dashboardGuards } from './auth/guards.js';
import type { TokenVerifier } from './auth/token-verifier.js';
import type { Repositories } from './repositories/index.js';
import { agentAdminRoutes } from './routes/agent-admin.js';
import { alertRoutes } from './routes/alerts.js';
import { auditEventRoutes } from './routes/audit-events.js';
import { configRoutes } from './routes/config.js';
import { credentialRotationRoutes } from './routes/credential-rotation.js';
import { enrollRoutes } from './routes/enroll.js';
import { enrollmentTokenRoutes } from './routes/enrollment-tokens.js';
import { healthRoutes } from './routes/health.js';
import { heartbeatRoutes } from './routes/heartbeat.js';
import { latestMetricsRoutes } from './routes/latest-metrics.js';
import { machineRoutes } from './routes/machines.js';
import { metricsHistoryRoutes } from './routes/metrics-history.js';
import { metricsRoutes } from './routes/metrics.js';
import { meRoutes } from './routes/me.js';
import { processViewRoutes } from './routes/process-views.js';
import { processRoutes } from './routes/processes.js';
import type { RateLimits } from './security/limits.js';
import type { SecurityAudit } from './security/security-audit.js';

export interface Composition {
  readonly routes: RouteDefinition[];
  readonly guards: Guards;
}

export function compose(deps: {
  readonly repositories: Repositories;
  readonly verifier: TokenVerifier;
  readonly limits: RateLimits;
  readonly audit: SecurityAudit;
  readonly isReady: () => Promise<boolean>;
}): Composition {
  const { repositories, limits, audit } = deps;
  return {
    routes: [
      ...healthRoutes({ isReady: deps.isReady }),
      ...meRoutes(),
      ...machineRoutes({ machines: repositories.machines }),
      ...enrollmentTokenRoutes({ tokens: repositories.enrollmentTokens }),
      ...enrollRoutes({ agents: repositories.agents, limits, audit }),
      ...agentAdminRoutes({ agents: repositories.agentAdmin }),
      ...credentialRotationRoutes({ agents: repositories.agents }),
      ...heartbeatRoutes({ agents: repositories.agents }),
      ...metricsRoutes({ metrics: repositories.metrics }),
      ...alertRoutes({ alerts: repositories.alerts }),
      ...metricsHistoryRoutes({ history: repositories.metricsHistory }),
      ...latestMetricsRoutes({ latest: repositories.latestMetrics }),
      ...processRoutes({ processes: repositories.processes }),
      ...processViewRoutes({ processes: repositories.processReads }),
      ...configRoutes({ config: repositories.config }),
      ...auditEventRoutes({ audit: repositories.audit }),
    ],
    guards: {
      ...dashboardGuards({
        verifier: deps.verifier,
        profiles: repositories.profiles,
        audit,
      }),
      ...agentGuard({ agents: repositories.agents, limits, audit }),
      enrollment: enrollmentGuard({ limits, audit }),
    },
  };
}
