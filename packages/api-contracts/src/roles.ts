// Which role may call which endpoint (story E3-10, docs/api/contracts.md section 7). Browser-safe.
// Derived from the endpoint definitions, so the matrix cannot drift from the contracts. The API enforces it
// itself (the backend is the trusted boundary); the web app uses it to decide which actions to show.
import type { AuthKind, UserRole } from '@smd/shared-types';
import {
  acknowledgeAlertContract,
  alertRulesContract,
  alertsContract,
  latestMetricsContract,
  machineAlertsContract,
  machineDetailContract,
  machineListContract,
  machineRecommendationsContract,
  meContract,
  metricsHistoryContract,
  inventoryViewContract,
  recommendationsContract,
  topProcessesViewContract,
} from './dashboard.js';
import { listAuditEventsContract } from './audit.js';
import type { EndpointContract } from './endpoint.js';
import {
  enrollContract,
  issueTokenContract,
  listAgentsContract,
  listTokensContract,
  revokeAgentContract,
  revokeTokenContract,
  requestRotationContract,
  rotateCredentialContract,
  rotateOwnCredentialContract,
} from './enrollment.js';
import { healthContract } from './health.js';
import { heartbeatContract } from './heartbeat.js';
import { metricsContract } from './metrics.js';
import { processInventoryContract, topProcessesContract } from './processes.js';
import {
  defaultConfigContract,
  machineConfigContract,
  patchAlertRuleContract,
  updateDefaultConfigContract,
  updateMachineConfigContract,
} from './settings.js';

/** Every endpoint of release 1 (H1, A1 to A6, D1 to D13, S1 to S5, M1 to M8). */
export const ALL_CONTRACTS: readonly EndpointContract[] = [
  healthContract,
  enrollContract,
  heartbeatContract,
  rotateOwnCredentialContract,
  metricsContract,
  topProcessesContract,
  processInventoryContract,
  machineListContract,
  machineDetailContract,
  latestMetricsContract,
  metricsHistoryContract,
  topProcessesViewContract,
  inventoryViewContract,
  alertsContract,
  machineAlertsContract,
  acknowledgeAlertContract,
  recommendationsContract,
  machineRecommendationsContract,
  alertRulesContract,
  meContract,
  machineConfigContract,
  updateMachineConfigContract,
  defaultConfigContract,
  updateDefaultConfigContract,
  patchAlertRuleContract,
  issueTokenContract,
  listTokensContract,
  revokeTokenContract,
  listAgentsContract,
  revokeAgentContract,
  rotateCredentialContract,
  requestRotationContract,
  listAuditEventsContract,
];

/** Who may call an endpoint: a public one anyone, a session endpoint its roles, agent endpoints no dashboard role. */
export function isRoleAllowed(
  role: UserRole,
  contract: EndpointContract,
): boolean {
  const auth: AuthKind = contract.auth;
  if (auth === 'none') return true;
  if (auth === 'session') return contract.roles.includes(role);
  return false;
}

/** The endpoint ids each dashboard role may call, in contract order. */
export function roleMatrix(): Record<UserRole, string[]> {
  const ids = (role: UserRole): string[] =>
    ALL_CONTRACTS.filter((contract) => isRoleAllowed(role, contract)).map(
      (contract) => contract.id,
    );
  return { viewer: ids('viewer'), admin: ids('admin') };
}
