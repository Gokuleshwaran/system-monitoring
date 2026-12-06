// The model of the agent settings form (E8-16). Every setting is a text box; an empty box means "use the default"
// (null in the overrides). The floors and ceilings are read from the contract's own schema, so the form can never
// offer a value the API refuses, and the whole object is checked against that schema before it is sent.
import { configOverridesSchema } from '@smd/api-contracts';
import type { AgentConfig, ConfigOverrides } from '@smd/api-contracts';

export interface FieldSpec {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  readonly min: number | null;
  readonly max: number | null;
  readonly effective: (config: AgentConfig) => string | number | null;
  readonly override: (
    overrides: ConfigOverrides,
  ) => string | number | null | undefined;
  readonly kind: 'number' | 'text';
}

interface Bounded {
  unwrap(): { unwrap(): { minValue: number | null; maxValue: number | null } };
}
const bounds = (schema: Bounded) => {
  const number = schema.unwrap().unwrap();
  return { min: number.minValue, max: number.maxValue };
};

const intervals = configOverridesSchema.shape.intervals_s.unwrap().shape;
const queue = configOverridesSchema.shape.queue.unwrap().shape;

const interval = (key: keyof typeof intervals, label: string): FieldSpec => ({
  key: `intervals_s.${key}`,
  label,
  unit: 'seconds',
  kind: 'number',
  ...bounds(intervals[key] as unknown as Bounded),
  effective: (config) => config.intervals_s[key],
  override: (overrides) => overrides.intervals_s?.[key],
});

export const FIELDS: readonly FieldSpec[] = [
  interval('cpu_mem', 'CPU and memory sampling'),
  interval('slow', 'GPU and slower metrics'),
  interval('device', 'Disks, interfaces and GPUs'),
  interval('batch', 'Sending a batch of metrics'),
  interval('heartbeat', 'Heartbeat'),
  interval('top_process', 'Top processes'),
  interval('inventory', 'Full process inventory'),
  {
    key: 'top_n',
    label: 'Number of top processes',
    unit: 'processes',
    kind: 'number',
    ...bounds(configOverridesSchema.shape.top_n as unknown as Bounded),
    effective: (config) => config.top_n,
    override: (overrides) => overrides.top_n,
  },
  {
    key: 'queue.max_age_hours',
    label: 'Offline buffer, longest age',
    unit: 'hours',
    kind: 'number',
    ...bounds(queue.max_age_hours as unknown as Bounded),
    effective: (config) => config.queue.max_age_hours,
    override: (overrides) => overrides.queue?.max_age_hours,
  },
  {
    key: 'queue.max_bytes',
    label: 'Offline buffer, largest size',
    unit: 'bytes',
    kind: 'number',
    ...bounds(queue.max_bytes as unknown as Bounded),
    effective: (config) => config.queue.max_bytes,
    override: (overrides) => overrides.queue?.max_bytes,
  },
  {
    key: 'network_interface_override',
    label: 'Network interface to report',
    unit: '',
    kind: 'text',
    min: null,
    max: null,
    effective: (config) => config.network_interface_override,
    override: (overrides) => overrides.network_interface_override,
  },
];

/** Adds a floor and ceiling error for every number field that parsed but is out of range. */
function addRangeErrors(
  parsed: Record<string, number | string | null>,
  errors: Record<string, string>,
) {
  for (const f of FIELDS) {
    const value = parsed[f.key];
    if (
      f.kind === 'number' &&
      typeof value === 'number' &&
      f.min !== null &&
      f.max !== null &&
      (value < f.min || value > f.max)
    ) {
      errors[f.key] = `Must be between ${f.min} and ${f.max}.`;
    }
  }
}

export type FormValues = Readonly<Record<string, string>>;

export function valuesFrom(overrides: ConfigOverrides): FormValues {
  return Object.fromEntries(
    FIELDS.map((f) => [f.key, String(f.override(overrides) ?? '')]),
  );
}

export type BuildResult =
  | { readonly ok: true; readonly overrides: ConfigOverrides }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

export function buildOverrides(values: FormValues): BuildResult {
  const errors: Record<string, string> = {};
  const parsed: Record<string, number | string | null> = {};
  for (const f of FIELDS) {
    const text = (values[f.key] ?? '').trim();
    if (text === '') {
      parsed[f.key] = null;
    } else if (f.kind === 'text') {
      parsed[f.key] = text;
    } else if (!/^\d+$/.test(text)) {
      errors[f.key] = 'Enter a whole number, or leave empty for the default.';
    } else {
      parsed[f.key] = Number(text);
    }
  }
  addRangeErrors(parsed, errors);
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const candidate = {
    intervals_s: Object.fromEntries(
      FIELDS.filter((f) => f.key.startsWith('intervals_s.')).map((f) => [
        f.key.slice('intervals_s.'.length),
        parsed[f.key],
      ]),
    ),
    top_n: parsed['top_n'],
    queue: {
      max_age_hours: parsed['queue.max_age_hours'],
      max_bytes: parsed['queue.max_bytes'],
    },
    network_interface_override: parsed['network_interface_override'],
  };
  const result = configOverridesSchema.safeParse(candidate);
  if (result.success) return { ok: true, overrides: result.data };
  for (const issue of result.error.issues) {
    const key = issue.path.join('.');
    const field = FIELDS.find((f) => f.key === key);
    if (field && errors[field.key] === undefined) {
      errors[field.key] =
        field.min !== null && field.max !== null
          ? `Must be between ${field.min} and ${field.max}.`
          : issue.message;
    }
  }
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------------------------------------
// The default configuration (E8-17, S3 and S4): every value is required, so there is no "use the default" box.
// ---------------------------------------------------------------------------------------------------------
import { agentConfigSchema } from '@smd/api-contracts';

export function valuesFromConfig(config: AgentConfig): FormValues {
  return Object.fromEntries(
    FIELDS.map((f) => [f.key, String(f.effective(config) ?? '')]),
  );
}

export type BuildConfigResult =
  | { readonly ok: true; readonly config: AgentConfig }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

export function buildFullConfig(values: FormValues): BuildConfigResult {
  const errors: Record<string, string> = {};
  const parsed: Record<string, number | string | null> = {};
  for (const f of FIELDS) {
    const text = (values[f.key] ?? '').trim();
    if (f.kind === 'text') {
      parsed[f.key] = text === '' ? null : text;
    } else if (!/^\d+$/.test(text)) {
      errors[f.key] = 'Enter a whole number.';
    } else {
      parsed[f.key] = Number(text);
    }
  }
  addRangeErrors(parsed, errors);
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const candidate = {
    intervals_s: Object.fromEntries(
      FIELDS.filter((f) => f.key.startsWith('intervals_s.')).map((f) => [
        f.key.slice('intervals_s.'.length),
        parsed[f.key],
      ]),
    ),
    top_n: parsed['top_n'],
    queue: {
      max_age_hours: parsed['queue.max_age_hours'],
      max_bytes: parsed['queue.max_bytes'],
    },
    network_interface_override: parsed['network_interface_override'],
  };
  const result = agentConfigSchema.safeParse(candidate);
  if (result.success) return { ok: true, config: result.data };
  for (const issue of result.error.issues) {
    const field = FIELDS.find((f) => f.key === issue.path.join('.'));
    if (field && errors[field.key] === undefined) {
      errors[field.key] =
        field.min !== null && field.max !== null
          ? `Must be between ${field.min} and ${field.max}.`
          : issue.message;
    }
  }
  return { ok: false, errors };
}
