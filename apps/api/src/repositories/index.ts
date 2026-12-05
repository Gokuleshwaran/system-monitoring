// The repositories of the API (E7-3): one module per aggregate, each taking a `Queryable` so that the same code
// runs on the pool or inside a transaction. The remaining aggregates (metrics, processes, configuration, alerts)
// arrive with the endpoints that need them (E7-5 onwards); nothing is written here before it has a consumer.
import type { Queryable } from '../db/database.js';
import { AgentAdminRepository } from './agent-admin.js';
import { AlertRepository } from './alerts.js';
import { AuditRepository } from './audit.js';
import { ConfigRepository } from './config.js';
import { AgentRepository } from './agents.js';
import { EnrollmentTokenRepository } from './enrollment-tokens.js';
import { LatestMetricsRepository } from './latest-metrics.js';
import { MachineRepository } from './machines.js';
import { MetricsHistoryRepository } from './metrics-history.js';
import { MetricsRepository } from './metrics.js';
import { ProcessReadRepository } from './process-reads.js';
import { ProcessRepository } from './processes.js';
import { ProfileRepository } from './profiles.js';
import { SecurityEventRepository } from './security-events.js';

export interface Repositories {
  readonly machines: MachineRepository;
  readonly metrics: MetricsRepository;
  readonly metricsHistory: MetricsHistoryRepository;
  readonly alerts: AlertRepository;
  readonly latestMetrics: LatestMetricsRepository;
  readonly processes: ProcessRepository;
  readonly processReads: ProcessReadRepository;
  readonly config: ConfigRepository;
  readonly agents: AgentRepository;
  readonly profiles: ProfileRepository;
  readonly agentAdmin: AgentAdminRepository;
  readonly securityEvents: SecurityEventRepository;
  readonly audit: AuditRepository;
  readonly enrollmentTokens: EnrollmentTokenRepository;
}

export function createRepositories(db: Queryable): Repositories {
  return {
    machines: new MachineRepository(db),
    metrics: new MetricsRepository(db),
    metricsHistory: new MetricsHistoryRepository(db),
    alerts: new AlertRepository(db),
    latestMetrics: new LatestMetricsRepository(db),
    processes: new ProcessRepository(db),
    processReads: new ProcessReadRepository(db),
    config: new ConfigRepository(db),
    agents: new AgentRepository(db),
    profiles: new ProfileRepository(db),
    agentAdmin: new AgentAdminRepository(db),
    securityEvents: new SecurityEventRepository(db),
    audit: new AuditRepository(db),
    enrollmentTokens: new EnrollmentTokenRepository(db),
  };
}

export {
  AgentAdminRepository,
  AlertRepository,
  AuditRepository,
  AgentRepository,
  ConfigRepository,
  EnrollmentTokenRepository,
  LatestMetricsRepository,
  MachineRepository,
  MetricsHistoryRepository,
  MetricsRepository,
  ProcessReadRepository,
  ProcessRepository,
  ProfileRepository,
  SecurityEventRepository,
};
export type { AgentAuthRecord } from './agents.js';
export type { MachineRow } from './machines.js';
export type { ProfileRecord } from './profiles.js';
