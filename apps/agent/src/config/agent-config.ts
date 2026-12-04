// Agent configuration: approved defaults, then an optional local JSON file, then environment variables, all
// validated with the same schemas and floors/ceilings the heartbeat configuration uses (E4-3). Server-driven
// configuration through the heartbeat is applied in E5. A value outside its range is rejected (the E3 rule: a
// limit is never silently clamped); an unknown key is rejected; credentials are never read from the file.
import { readFileSync } from 'node:fs';
import {
  DEFAULT_AGENT_CONFIG,
  agentConfigSchema,
  configOverridesSchema,
} from '@smd/api-contracts';
import type { AgentConfig, ConfigOverrides } from '@smd/api-contracts';
import { AGENT_CONFIG_LIMITS } from '@smd/shared-types';
import type { EnvExitHooks, EnvSource } from '@smd/validation/env';
import type { z } from 'zod';
import { findCredentialFields } from './credentials.js';

/** The environment variable that names the config file. Without it, no file is read. */
export const CONFIG_FILE_ENV = 'AGENT_CONFIG_FILE';
const MAX_CONFIG_FILE_BYTES = 64 * 1024;

/** Environment variable -> setting. Each value must be a whole number except the interface name. */
const ENV_SETTINGS = {
  AGENT_INTERVAL_CPU_MEM_S: ['intervals_s', 'cpu_mem'],
  AGENT_INTERVAL_SLOW_S: ['intervals_s', 'slow'],
  AGENT_INTERVAL_DEVICE_S: ['intervals_s', 'device'],
  AGENT_INTERVAL_BATCH_S: ['intervals_s', 'batch'],
  AGENT_INTERVAL_HEARTBEAT_S: ['intervals_s', 'heartbeat'],
  AGENT_INTERVAL_TOP_PROCESS_S: ['intervals_s', 'top_process'],
  AGENT_INTERVAL_INVENTORY_S: ['intervals_s', 'inventory'],
  AGENT_TOP_N: ['top_n'],
  AGENT_QUEUE_MAX_BYTES: ['queue', 'max_bytes'],
  AGENT_QUEUE_MAX_AGE_HOURS: ['queue', 'max_age_hours'],
  AGENT_NETWORK_INTERFACE: ['network_interface_override'],
} as const;

export type ConfigLoadResult =
  | {
      readonly ok: true;
      readonly config: AgentConfig;
      readonly fileLoaded: boolean;
    }
  | { readonly ok: false; readonly errors: readonly string[] };

export interface ConfigSources {
  readonly env?: EnvSource;
  /** Reads a file as text; throws when it cannot be read. Injected by tests. */
  readonly readFile?: (path: string) => string;
}

function limitFor(path: readonly PropertyKey[]) {
  const [group, key] = path;
  const name = group === 'intervals_s' ? key : group;
  return typeof name === 'string' && name in AGENT_CONFIG_LIMITS
    ? AGENT_CONFIG_LIMITS[name as keyof typeof AGENT_CONFIG_LIMITS]
    : undefined;
}

/** One readable line per problem; it names the setting and never echoes a value. */
function describeIssues(source: string, error: z.ZodError): string[] {
  const lines: string[] = [];
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        const path = [...issue.path, key].join('.');
        lines.push(`${source}: unknown setting "${path}"`);
      }
      continue;
    }
    const path = issue.path.join('.') || '$';
    const limit = limitFor(issue.path);
    lines.push(
      limit
        ? `${source}: "${path}" must be a whole number from ${limit.min} to ${limit.max}`
        : `${source}: "${path}" is invalid (${issue.message})`,
    );
  }
  return lines;
}

function overridesFromEnv(env: EnvSource): {
  overrides: unknown;
  errors: string[];
} {
  const errors: string[] = [];
  const overrides: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(ENV_SETTINGS)) {
    const raw = env[name];
    if (raw === undefined || raw === '') continue;
    let value: string | number = raw;
    if (path[0] !== 'network_interface_override') {
      if (!/^\d+$/.test(raw)) {
        errors.push(`environment: ${name} must be a whole number`);
        continue;
      }
      value = Number(raw);
    }
    let target = overrides;
    for (const part of path.slice(0, -1)) {
      target = (target[part] ??= {}) as Record<string, unknown>;
    }
    target[path[path.length - 1] as string] = value;
  }
  return { overrides, errors };
}

/** Applies overrides on top of a config. `null` or an omitted value keeps the lower layer. */
function applyOverrides(base: AgentConfig, o: ConfigOverrides): AgentConfig {
  const intervals = { ...base.intervals_s };
  for (const [key, value] of Object.entries(o.intervals_s ?? {})) {
    if (typeof value === 'number') {
      intervals[key as keyof typeof intervals] = value;
    }
  }
  return {
    intervals_s: intervals,
    top_n: o.top_n ?? base.top_n,
    queue: {
      max_bytes: o.queue?.max_bytes ?? base.queue.max_bytes,
      max_age_hours: o.queue?.max_age_hours ?? base.queue.max_age_hours,
    },
    network_interface_override:
      o.network_interface_override ?? base.network_interface_override,
  };
}

function readConfigFile(
  path: string,
  read: (path: string) => string,
): { value?: unknown; errors: string[] } {
  let text: string;
  try {
    text = read(path);
  } catch {
    return {
      errors: [`config file: cannot read the file named by ${CONFIG_FILE_ENV}`],
    };
  }
  if (text.length > MAX_CONFIG_FILE_BYTES) {
    return { errors: ['config file: too large (limit 64 KiB)'] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message can quote part of the text, so it is not repeated.
    return { errors: ['config file: not valid JSON'] };
  }
  const credentials = findCredentialFields(parsed);
  if (credentials.length > 0) {
    return {
      errors: credentials.map(
        (field) =>
          `config file: "${field}" looks like a credential or token; credentials are not read from the config file`,
      ),
    };
  }
  return { value: parsed, errors: [] };
}

/** Loads the effective configuration: defaults, then the file, then the environment. */
export function loadAgentConfig(sources: ConfigSources = {}): ConfigLoadResult {
  const env = sources.env ?? process.env;
  const read = sources.readFile ?? ((path) => readFileSync(path, 'utf8'));
  const errors: string[] = [];
  let config: AgentConfig = DEFAULT_AGENT_CONFIG;
  let fileLoaded = false;

  const filePath = env[CONFIG_FILE_ENV];
  if (filePath !== undefined && filePath !== '') {
    const file = readConfigFile(filePath, read);
    errors.push(...file.errors);
    if (file.value !== undefined) {
      const parsed = configOverridesSchema.safeParse(file.value);
      if (parsed.success) {
        config = applyOverrides(config, parsed.data);
        fileLoaded = true;
      } else {
        errors.push(...describeIssues('config file', parsed.error));
      }
    }
  }

  const fromEnv = overridesFromEnv(env);
  errors.push(...fromEnv.errors);
  const envParsed = configOverridesSchema.safeParse(fromEnv.overrides);
  if (envParsed.success) {
    config = applyOverrides(config, envParsed.data);
  } else {
    errors.push(...describeIssues('environment', envParsed.error));
  }

  if (errors.length > 0) return { ok: false, errors };
  // Defence in depth: the merged result must itself be a valid configuration.
  const final = agentConfigSchema.safeParse(config);
  return final.success
    ? { ok: true, config: final.data, fileLoaded }
    : { ok: false, errors: describeIssues('configuration', final.error) };
}

const defaultHooks: EnvExitHooks = {
  report: (message) => process.stderr.write(`${message}\n`),
  exit: (code) => process.exit(code),
};

/** Like `loadAgentConfig`, but reports every problem and exits non-zero on failure. */
export function loadAgentConfigOrExit(
  sources: ConfigSources = {},
  hooks: EnvExitHooks = defaultHooks,
): { config: AgentConfig; fileLoaded: boolean } {
  const result = loadAgentConfig(sources);
  if (result.ok) return result;
  hooks.report(
    `Invalid agent configuration:\n${result.errors.map((line) => `  - ${line}`).join('\n')}`,
  );
  return hooks.exit(1);
}
