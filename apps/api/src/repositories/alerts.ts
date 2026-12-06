// Alerts, recommendations and alert rules, read side (E7-12), and the one alert action, acknowledge. Reads are
// plain selects, newest first, keyed by (time, id). The acknowledge write goes through the security-definer
// function `app.acknowledge_alert`, which re-checks the acting admin and audits in the same transaction. Ids are
// bigints in the database; they are cast to float8 here because the driver returns bigint as text (they stay far
// below 2^53). Caller text only travels as parameters.
import type { Queryable } from '../db/database.js';
import type { SeekCursor } from '../http/cursor.js';

export interface UserRef {
  readonly userId: string;
  readonly displayName: string | null;
}

export interface AlertRecord {
  readonly id: number;
  readonly machineIp: string;
  readonly ruleKey: string;
  readonly severity: 'warning' | 'critical';
  readonly status: 'open' | 'acknowledged' | 'cleared';
  readonly openedAt: Date;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: UserRef | null;
  readonly clearedAt: Date | null;
  readonly evidence: Record<string, unknown>;
  /** The volume or GPU an alert is about; null for machine-wide rules. Absent only in fixtures that predate E9-2. */
  readonly subject?: string | null;
  /** `opened_at` as the database prints it (microseconds): the cursor position. */
  readonly openedKey: string;
}

export interface AlertListQuery {
  /** Null = every machine (D7). */
  readonly machineIp: string | null;
  /** `active` is open and acknowledged together. */
  readonly status: 'open' | 'acknowledged' | 'cleared' | 'active' | null;
  readonly severity: 'warning' | 'critical' | null;
  readonly ruleKey: string | null;
  readonly after: SeekCursor | null;
  /** Rows to read (the caller asks for one more than the page). */
  readonly limit: number;
}

export interface RecommendationRecord {
  readonly id: number;
  readonly machineIp: string;
  readonly alertId: number | null;
  readonly ruleKey: string;
  readonly title: string;
  readonly detail: string | null;
  readonly evidence: Record<string, unknown>;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
  readonly createdKey: string;
}

export interface RecommendationListQuery {
  readonly machineIp: string | null;
  readonly alertId: number | null;
  readonly resolved: boolean | null;
  readonly after: SeekCursor | null;
  readonly limit: number;
}

export interface AlertRuleRecord {
  readonly ruleKey: string;
  readonly metric: string;
  readonly warningThreshold: number | null;
  readonly criticalThreshold: number | null;
  readonly windowSeconds: number;
  readonly clearPoints: number;
  readonly cooldownSeconds: number;
  readonly enabled: boolean;
  /** Increases on every real change of the rule (E9-2). */
  readonly version?: number;
}

export type RuleUpdateOutcome =
  | { readonly outcome: 'ok'; readonly changed: boolean }
  | { readonly outcome: 'not_found' }
  | {
      readonly outcome: 'invalid';
      readonly field: string;
      readonly message: string;
    };

export type AcknowledgeOutcome = 'ok' | 'not_found' | 'already_cleared';

interface AlertRaw {
  id: number;
  machine_ip: string;
  rule_key: string;
  severity: AlertRecord['severity'];
  status: AlertRecord['status'];
  opened_at: Date;
  acknowledged_at: Date | null;
  acknowledged_by: string | null;
  acknowledged_by_name: string | null;
  cleared_at: Date | null;
  evidence: Record<string, unknown>;
  subject?: string;
  opened_key: string;
}

interface RecommendationRaw {
  id: number;
  machine_ip: string;
  alert_id: number | null;
  rule_key: string;
  title: string;
  detail: string | null;
  evidence: Record<string, unknown>;
  created_at: Date;
  resolved_at: Date | null;
  created_key: string;
}

interface RuleRaw {
  rule_key: string;
  metric: string;
  warning_threshold: number | null;
  critical_threshold: number | null;
  window_seconds: number;
  clear_points: number;
  cooldown_seconds: number;
  enabled: boolean;
  version?: number;
}

const ALERT_COLUMNS = `
  a.id::float8 as id, host(a.machine_ip) as machine_ip, a.rule_key, a.severity, a.status, a.opened_at,
  a.acknowledged_at, a.acknowledged_by, p.display_name as acknowledged_by_name, a.cleared_at, a.evidence, a.subject,
  to_char(a.opened_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as opened_key`;

const toAlert = (r: AlertRaw): AlertRecord => ({
  id: r.id,
  machineIp: r.machine_ip,
  ruleKey: r.rule_key,
  severity: r.severity,
  status: r.status,
  openedAt: r.opened_at,
  acknowledgedAt: r.acknowledged_at,
  acknowledgedBy:
    r.acknowledged_by === null
      ? null
      : { userId: r.acknowledged_by, displayName: r.acknowledged_by_name },
  clearedAt: r.cleared_at,
  evidence: r.evidence,
  ...(r.subject === undefined
    ? {}
    : { subject: r.subject === '' ? null : r.subject }),
  openedKey: r.opened_key,
});

const RULE_COLUMNS = `rule_key, metric, warning_threshold, critical_threshold, window_seconds::int as window_seconds,
  clear_points::int as clear_points, cooldown_seconds::int as cooldown_seconds, enabled, version`;

const toRule = (r: RuleRaw): AlertRuleRecord => ({
  ruleKey: r.rule_key,
  metric: r.metric,
  warningThreshold: r.warning_threshold,
  criticalThreshold: r.critical_threshold,
  windowSeconds: r.window_seconds,
  clearPoints: r.clear_points,
  cooldownSeconds: r.cooldown_seconds,
  enabled: r.enabled,
  ...(r.version === undefined ? {} : { version: r.version }),
});

export class AlertRepository {
  constructor(private readonly db: Queryable) {}

  async machineExists(ip: string): Promise<boolean> {
    const rows = await this.db.query<{ one: number }>(
      'select 1 as one from app.machines where ip_address = $1::inet',
      [ip],
    );
    return rows.length > 0;
  }

  /** One page of alerts, newest first (D7, D8). */
  async listAlerts(query: AlertListQuery): Promise<AlertRecord[]> {
    const rows = await this.db.query<AlertRaw>(
      `select ${ALERT_COLUMNS}
         from app.alerts a
         left join app.profiles p on p.user_id = a.acknowledged_by
        where ($1::inet is null or a.machine_ip = $1::inet)
          and ($2::text is null
               or ($2::text = 'active' and a.status <> 'cleared')
               or a.status = $2::text)
          and ($3::text is null or a.severity = $3::text)
          and ($4::text is null or a.rule_key = $4::text)
          and ($5::timestamptz is null or (a.opened_at, a.id) < ($5::timestamptz, $6::bigint))
        order by a.opened_at desc, a.id desc
        limit $7::int`,
      [
        query.machineIp,
        query.status,
        query.severity,
        query.ruleKey,
        query.after?.at ?? null,
        query.after?.id ?? null,
        query.limit,
      ],
    );
    return rows.map(toAlert);
  }

  /** One alert of one machine, or null. */
  async findAlert(ip: string, id: number): Promise<AlertRecord | null> {
    const rows = await this.db.query<AlertRaw>(
      `select ${ALERT_COLUMNS}
         from app.alerts a
         left join app.profiles p on p.user_id = a.acknowledged_by
        where a.machine_ip = $1::inet and a.id = $2::bigint`,
      [ip, id],
    );
    const row = rows[0];
    return row === undefined ? null : toAlert(row);
  }

  /** D9. The database function checks the admin again and audits; it never changes a cleared alert. */
  async acknowledge(input: {
    readonly ip: string;
    readonly alertId: number;
    readonly actor: string;
    readonly requestId: string;
  }): Promise<AcknowledgeOutcome> {
    const rows = await this.db.query<{ result: { outcome?: string } }>(
      'select app.acknowledge_alert($1::inet, $2::bigint, $3::uuid, $4::text) as result',
      [input.ip, input.alertId, input.actor, input.requestId],
    );
    const outcome = rows[0]?.result.outcome;
    if (outcome === 'ok' || outcome === 'already_cleared') return outcome;
    return 'not_found';
  }

  /** One page of recommendations, newest first (D10, D11). */
  async listRecommendations(
    query: RecommendationListQuery,
  ): Promise<RecommendationRecord[]> {
    const rows = await this.db.query<RecommendationRaw>(
      `select r.id::float8 as id, host(r.machine_ip) as machine_ip, r.alert_id::float8 as alert_id, r.rule_key,
              r.title, r.detail, r.evidence, r.created_at, r.resolved_at,
              to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_key
         from app.recommendations r
        where ($1::inet is null or r.machine_ip = $1::inet)
          and ($2::bigint is null or r.alert_id = $2::bigint)
          and ($3::boolean is null or (r.resolved_at is not null) = $3::boolean)
          and ($4::timestamptz is null or (r.created_at, r.id) < ($4::timestamptz, $5::bigint))
        order by r.created_at desc, r.id desc
        limit $6::int`,
      [
        query.machineIp,
        query.alertId,
        query.resolved,
        query.after?.at ?? null,
        query.after?.id ?? null,
        query.limit,
      ],
    );
    return rows.map((r) => ({
      id: r.id,
      machineIp: r.machine_ip,
      alertId: r.alert_id,
      ruleKey: r.rule_key,
      title: r.title,
      detail: r.detail,
      evidence: r.evidence,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
      createdKey: r.created_key,
    }));
  }

  /** Every alert rule with its thresholds (D12). */
  async listRules(): Promise<AlertRuleRecord[]> {
    const rows = await this.db.query<RuleRaw>(
      `select ${RULE_COLUMNS}
         from app.alert_rules
        order by rule_key`,
    );
    return rows.map(toRule);
  }

  /** One rule, or null. */
  async findRule(ruleKey: string): Promise<AlertRuleRecord | null> {
    const rows = await this.db.query<RuleRaw>(
      `select ${RULE_COLUMNS} from app.alert_rules where rule_key = $1::text`,
      [ruleKey],
    );
    const row = rows[0];
    return row === undefined ? null : toRule(row);
  }

  /**
   * S5. The database function checks the admin again, validates every bound, increases the version only on a real
   * change and audits in the same transaction. `patch` carries only the fields to change.
   */
  async updateRule(input: {
    readonly ruleKey: string;
    readonly patch: Record<string, unknown>;
    readonly actor: string;
    readonly requestId: string;
  }): Promise<RuleUpdateOutcome> {
    const rows = await this.db.query<{
      result: {
        outcome?: string;
        changed?: boolean;
        field?: string;
        message?: string;
      };
    }>(
      'select app.update_alert_rule($1::text, $2::jsonb, $3::uuid, $4::text) as result',
      [
        input.ruleKey,
        JSON.stringify(input.patch),
        input.actor,
        input.requestId,
      ],
    );
    const result = rows[0]?.result;
    if (result?.outcome === 'ok') {
      return { outcome: 'ok', changed: result.changed === true };
    }
    if (result?.outcome === 'invalid') {
      return {
        outcome: 'invalid',
        field: result.field ?? '$',
        message: result.message ?? 'The value is not valid.',
      };
    }
    return { outcome: 'not_found' };
  }
}
