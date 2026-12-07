import type { HostTelemetrySnapshot } from './machine-service.js';

/** Capability names accepted by `relay_acquire.require` (machctl CL-2 + simctl; DC-97). */
export const CAPABILITY_NAMES = [
  'metal3',
  'durable',
  'virtual',
  'unity',
  'unreal',
  'xcode',
  'simctl',
  'cua-driver',
  'claude-code',
  'codex',
  'ci-idle',
] as const;

export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

/** Host isolation modes accepted by `relay_acquire.isolation` (DC-97). */
export const ISOLATION_MODES = ['shared', 'exclusive'] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/** Maximum host CPU busy percentage permitted for `exclusive` admission. */
export const EXCLUSIVE_MAX_CPU_BUSY_PCT = 35;

type UnknownRecord = Record<string, unknown>;

function asObject(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function section(record: UnknownRecord, name: string): UnknownRecord | undefined {
  const caps = asObject(record.capabilities);
  return caps ? asObject(caps[name]) : undefined;
}

function installed(record: UnknownRecord, name: string): boolean {
  const software = section(record, 'software');
  if (!software) return false;
  const value = software[name];
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  const obj = asObject(value);
  if (obj) return Object.keys(obj).length > 0;
  return false;
}

function agentReady(record: UnknownRecord, softwareName: string, agentName: string): boolean {
  if (!installed(record, softwareName)) return false;
  const agents = section(record, 'agents');
  if (!agents) return true;
  const state = asObject(agents[agentName]);
  if (!state) return true;
  return state.key === 'present' && state.endpoint === 'present';
}

export function ciIdle(record: UnknownRecord): boolean {
  const runner = section(record, 'ci_runner');
  if (!runner) return false;
  if (runner.present === false) return true;
  if (runner.present === true) return runner.busy === false;
  return false;
}

export function ciBusy(telemetry?: HostTelemetrySnapshot | null, record?: UnknownRecord): boolean {
  if (telemetry?.ci_runner_busy === true) return true;
  if (record) {
    const runner = section(record, 'ci_runner');
    if (runner?.busy === true) return true;
  }
  return false;
}

export function recordKind(record: UnknownRecord): 'durable' | 'virtual' {
  return record.kind === 'durable' ? 'durable' : 'virtual';
}

/** Whether one durable machine record or virtual offer satisfies capability `name` (MM-3 / CL-2). */
export function hasCapability(record: UnknownRecord, name: CapabilityName): boolean {
  switch (name) {
    case 'durable':
      return recordKind(record) === 'durable';
    case 'virtual':
      return recordKind(record) === 'virtual';
    case 'metal3':
      return section(record, 'gpu')?.metal3 === true;
    case 'unity':
      return installed(record, 'unity');
    case 'unreal':
      return installed(record, 'unreal');
    case 'xcode':
    case 'simctl':
      return installed(record, 'xcode');
    case 'cua-driver':
      return installed(record, 'cua_driver');
    case 'claude-code':
      return agentReady(record, 'claude_code', 'claude_code');
    case 'codex':
      return agentReady(record, 'codex', 'codex');
    case 'ci-idle':
      return ciIdle(record);
    default:
      return false;
  }
}

export function hasAllCapabilities(record: UnknownRecord, names: readonly CapabilityName[]): boolean {
  return names.every(name => hasCapability(record, name));
}

/** Return a diagnostic reason when telemetry violates the `exclusive` contention threshold, else undefined. */
export function telemetryUnhealthyReason(telemetry?: HostTelemetrySnapshot | null): string | undefined {
  if (!telemetry) return undefined;
  const reasons: string[] = [];
  if (typeof telemetry.cpu_busy_pct === 'number' && Number.isFinite(telemetry.cpu_busy_pct) && telemetry.cpu_busy_pct >= EXCLUSIVE_MAX_CPU_BUSY_PCT) {
    reasons.push(`cpu_busy_pct=${telemetry.cpu_busy_pct}% >= ${EXCLUSIVE_MAX_CPU_BUSY_PCT}%`);
  }
  if (telemetry.memory_pressure === 'warn' || telemetry.memory_pressure === 'critical') {
    reasons.push(`memory_pressure=${telemetry.memory_pressure}`);
  }
  if (telemetry.thermal_state === 'serious' || telemetry.thermal_state === 'critical') {
    reasons.push(`thermal_state=${telemetry.thermal_state}`);
  }
  return reasons.length ? reasons.join(', ') : undefined;
}

/** Suggested non-blocking wait duration (seconds, clamped to [15, 60]) for `CAPACITY_BUSY`. */
export function computeRetryAfterSeconds(candidates: ReadonlyArray<{ leaseTtlRemainingSeconds?: number | null }>): number {
  const positive = candidates
    .map(c => c.leaseTtlRemainingSeconds)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!positive.length) return 30;
  const soonest = Math.round(Math.min(...positive));
  return Math.max(15, Math.min(60, soonest));
}
