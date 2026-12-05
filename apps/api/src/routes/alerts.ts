// D7 to D12 (E7-12): alerts, the one alert action (acknowledge, admin only), recommendations and alert rules.
// Reads are viewer and admin. There is no mute, no escalation and no other state change; alert generation is E9.
// Machine-scoped reads of an unknown IP are `404 machine_not_found`; acknowledge answers `404 alert_not_found` for
// an unknown id on that machine and `409 alert_already_cleared` for a cleared alert; acknowledging twice is `200`.
import {
  acknowledgeAlertContract,
  alertPathParamsSchema,
  alertRulesContract,
  alertRulesResponseSchema,
  alertSchema,
  alertsContract,
  alertsQuerySchema,
  alertsResponseSchema,
  machineAlertsContract,
  machineAlertsQuerySchema,
  machinePathParamsSchema,
  machineRecommendationsContract,
  machineRecommendationsQuerySchema,
  recommendationsContract,
  recommendationsQuerySchema,
  recommendationsResponseSchema,
} from '@smd/api-contracts';
import { decodeSeekCursor, encodeSeekCursor } from '../http/cursor.js';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  AlertListQuery,
  AlertRecord,
  AlertRepository,
  RecommendationListQuery,
  RecommendationRecord,
} from '../repositories/alerts.js';

const iso = (date: Date | null): string | null =>
  date === null ? null : date.toISOString();

function toAlertItem(a: AlertRecord) {
  return {
    id: a.id,
    machine_ip: a.machineIp,
    rule_key: a.ruleKey,
    severity: a.severity,
    status: a.status,
    opened_at: a.openedAt.toISOString(),
    acknowledged_at: iso(a.acknowledgedAt),
    acknowledged_by:
      a.acknowledgedBy === null
        ? null
        : {
            user_id: a.acknowledgedBy.userId,
            display_name: a.acknowledgedBy.displayName,
          },
    cleared_at: iso(a.clearedAt),
    evidence: a.evidence,
  };
}

function toRecommendationItem(r: RecommendationRecord) {
  return {
    id: r.id,
    machine_ip: r.machineIp,
    alert_id: r.alertId,
    rule_key: r.ruleKey,
    title: r.title,
    detail: r.detail,
    evidence: r.evidence,
    created_at: r.createdAt.toISOString(),
    resolved_at: iso(r.resolvedAt),
  };
}

export function alertRoutes(deps: {
  readonly alerts: AlertRepository;
}): RouteDefinition[] {
  const { alerts } = deps;

  async function alertPage(
    query: {
      status?: AlertListQuery['status'] | undefined;
      severity?: AlertListQuery['severity'] | undefined;
      rule_key?: string | undefined;
      cursor?: string | undefined;
      limit: number;
    },
    machineIp: string | null,
  ) {
    const rows = await alerts.listAlerts({
      machineIp,
      status: query.status ?? null,
      severity: query.severity ?? null,
      ruleKey: query.rule_key ?? null,
      after: query.cursor === undefined ? null : decodeSeekCursor(query.cursor),
      limit: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return alertsResponseSchema.parse({
      items: page.map(toAlertItem),
      next_cursor:
        rows.length > query.limit && last !== undefined
          ? encodeSeekCursor({ at: last.openedKey, id: last.id })
          : null,
    });
  }

  async function recommendationPage(
    query: {
      alert_id?: number | undefined;
      resolved?: boolean | undefined;
      cursor?: string | undefined;
      limit: number;
    },
    machineIp: string | null,
  ) {
    const request: RecommendationListQuery = {
      machineIp,
      alertId: query.alert_id ?? null,
      resolved: query.resolved ?? null,
      after: query.cursor === undefined ? null : decodeSeekCursor(query.cursor),
      limit: query.limit + 1,
    };
    const rows = await alerts.listRecommendations(request);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return recommendationsResponseSchema.parse({
      items: page.map(toRecommendationItem),
      next_cursor:
        rows.length > query.limit && last !== undefined
          ? encodeSeekCursor({ at: last.createdKey, id: last.id })
          : null,
    });
  }

  return [
    defineRoute({
      contract: alertsContract,
      handler: async (req, res) => {
        const query = parseInput(alertsQuerySchema, req.query);
        res.json(await alertPage(query, query.machine_ip ?? null));
      },
    }),

    defineRoute({
      contract: machineAlertsContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const query = parseInput(machineAlertsQuerySchema, req.query);
        if (!(await alerts.machineExists(ip))) {
          throw new ApiError('machine_not_found');
        }
        res.json(await alertPage(query, ip));
      },
    }),

    defineRoute({
      contract: acknowledgeAlertContract,
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { ip, alert_id } = parseInput(alertPathParamsSchema, req.params);
        const outcome = await alerts.acknowledge({
          ip,
          alertId: alert_id,
          actor: user.userId,
          requestId: req.id,
        });
        if (outcome === 'already_cleared') {
          throw new ApiError('alert_already_cleared');
        }
        if (outcome === 'not_found') {
          throw new ApiError(
            (await alerts.machineExists(ip))
              ? 'alert_not_found'
              : 'machine_not_found',
          );
        }
        const alert = await alerts.findAlert(ip, alert_id);
        if (alert === null) throw new ApiError('alert_not_found');
        res.json(alertSchema.parse(toAlertItem(alert)));
      },
    }),

    defineRoute({
      contract: recommendationsContract,
      handler: async (req, res) => {
        const query = parseInput(recommendationsQuerySchema, req.query);
        res.json(await recommendationPage(query, query.machine_ip ?? null));
      },
    }),

    defineRoute({
      contract: machineRecommendationsContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machinePathParamsSchema, req.params);
        const query = parseInput(machineRecommendationsQuerySchema, req.query);
        if (!(await alerts.machineExists(ip))) {
          throw new ApiError('machine_not_found');
        }
        res.json(await recommendationPage(query, ip));
      },
    }),

    defineRoute({
      contract: alertRulesContract,
      handler: async (_req, res) => {
        const rules = await alerts.listRules();
        res.json(
          alertRulesResponseSchema.parse({
            items: rules.map((r) => ({
              rule_key: r.ruleKey,
              metric: r.metric,
              warning_threshold: r.warningThreshold,
              critical_threshold: r.criticalThreshold,
              window_seconds: r.windowSeconds,
              clear_points: r.clearPoints,
              cooldown_seconds: r.cooldownSeconds,
              enabled: r.enabled,
            })),
          }),
        );
      },
    }),
  ];
}
