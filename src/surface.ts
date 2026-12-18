import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { RelayManager } from './manager.js';
import { relayParameters, toolInputSchema, validateRelayInput, type RelayAction } from './schema.js';
import type { ImageResult } from './images.js';

/**
 * The relay's host-agnostic surface: the identity and model-facing text of
 * every tool but relay_status, the action dispatch and the bounded result
 * rendering. The MCP server (`src/server.ts`) wraps exactly this and adds
 * relay_status, so every MCP client (Claude Code, pi through pi-mcp-adapter,
 * or a bare MCP client) sees the same fourteen tools with the same schemas,
 * results and error semantics.
 */
export interface RelayToolAnnotations { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
export interface RelayTool { name: string; title: string; description: string; annotations: RelayToolAnnotations; action: RelayAction }

/** Read-only tools: they never change the VM, and calling one again changes nothing new. */
const readOnly: RelayToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** A tool that acts on the VM. `destructive` is true only for the two tools that destroy it; `openWorld` is true only for the tools that run guest code, which may reach the network. */
const acts = (openWorld: boolean, destructive = false): RelayToolAnnotations => ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: openWorld });

export const relayTools: readonly RelayTool[] = [
  {
    name: 'relay_search', action: 'search', title: 'Search installed applications', annotations: readOnly,
    description: 'Search image application inventories across reachable machine-service instances to find images containing a named package. Read-only discovery that never allocates capacity or selects an image automatically.',
  },
  {
    name: 'relay_probe', action: 'probe', title: 'Probe host and guest readiness', annotations: readOnly,
    description: 'Inspect current machine-service instances, host capacity, telemetry, and owned guests, or inspect language runtimes and capture capability inside an acquired guest. Read-only live state query safe to repeat after context compaction.',
  },
  {
    name: 'relay_acquisition_capabilities', action: 'acquisition-capabilities', title: 'Read acquisition capabilities', annotations: readOnly,
    description: 'Query reachable machine-service instances for their supported VNC console backends by guest operating system. Read-only capability check that never allocates or modifies leases.',
  },
  {
    name: 'relay_acquire', action: 'acquire', title: 'Acquire a machine', annotations: acts(false),
    description: 'Lease a virtual machine or durable Mac and start its session renewal heartbeat, using exclusive host isolation whenever sharing the host would compromise the correctness of execution results. Fails fast with retryable CAPACITY_BUSY on host contention or non-retryable CAPABILITY_UNAVAILABLE when no instance offers the target.',
  },
  {
    name: 'relay_stage', action: 'stage', title: 'Stage the guest runtime', annotations: acts(false),
    description: 'Upload and verify the guest execution runtime along with optional workspace and support files on an acquired guest. Must succeed before non-diagnostic script execution and can reset recording into a fresh evidence session on the same guest.',
  },
  {
    name: 'relay_script', action: 'run', title: 'Run a guest script', annotations: acts(true),
    description: 'Execute one recorded script step inside the guest and capture before-and-after display snapshots when capture software is active. Returns bounded output and a pending after-snapshot reference while retaining the lease on failure or uncertainty.',
  },
  {
    name: 'relay_image', action: 'image', title: 'Retrieve a saved image', annotations: readOnly,
    description: 'Retrieve a saved display snapshot or declared guest workspace image as an inline preview block without re-running guest actions. Waits for pending background snapshot transfers within a bounded deadline.',
  },
  {
    name: 'relay_extract', action: 'extract', title: 'Extract declared outputs', annotations: acts(false),
    description: 'Pull declared output files from the guest workspace into a timestamped host directory with hash verification before finishing the lease.',
  },
  {
    name: 'relay_finish', action: 'finish', title: 'Finish and deliver evidence', annotations: acts(false, true),
    description: 'Extract all declared outputs, seal and verify the portable evidence manifest, and release and destroy the guest lease while leaving sibling guests running.',
  },
  {
    name: 'relay_release', action: 'release', title: 'Release the VM', annotations: acts(false, true),
    description: 'Destroy and unregister an acquired guest lease without sealing final task completion, retaining already collected evidence while leaving sibling guests running.',
  },
  {
    name: 'relay_console_resolve', action: 'console-resolve', title: 'Resolve console status', annotations: readOnly,
    description: 'Read current non-secret VNC console readiness and active viewing attempt state for an acquired virtual machine.',
  },
  {
    name: 'relay_console_open', action: 'console-open', title: 'Open console viewing', annotations: acts(false),
    description: 'Launch local VNC console viewing on the service host for an acquired virtual machine only when explicitly requested by the user.',
  },
  {
    name: 'relay_console_cancel', action: 'console-cancel', title: 'Cancel console viewing', annotations: acts(false),
    description: 'Close an active or uncertain VNC console viewing attempt without releasing the underlying guest lease.',
  },
];

/** A tool's own input schema, derived fresh from the strict contract branch its `action` selects. */
export function relayToolInputSchema(tool: RelayTool): Record<string, unknown> {
  return toolInputSchema(tool.action);
}

/** Map one MCP call's tool name and arguments back to the strict contract's action shape, e.g. `relay_script` args become `{ action: 'run', ...args }`, then dispatched through `relayCall` exactly as the retired single `relay` tool was. */
export function relayToolInput(name: string, args: Record<string, unknown>): unknown {
  const tool = relayTools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Unknown relay tool: ${name}`);
  return { action: tool.action, ...args };
}

/** The tool's input schema as plain JSON (TypeBox symbol keys dropped), for front ends that hand JSON Schema to a runtime. */
export function relayJsonSchema(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(relayParameters)) as Record<string, unknown>;
}

export interface RelayRendered { text: string; details: unknown; resultPath?: string }
/** A typed image block for the runtime's tool result: base64 bytes without a data-URL prefix. */
export interface RelayImageContent { type: 'image'; data: string; mimeType: string }
export interface RelayCallResult extends RelayRendered {
  isError: boolean;
  /** For an image-bearing result: the delivery outcome and identity, kept beside the text so truncation never hides them. */
  imageDelivery?: Omit<ImageResult, 'content'>;
  /** The delivered image, when the delivery attached one. */
  image?: RelayImageContent;
}
/** The details kind of an image-bearing result; a front end may use it to tell such results apart. */
export const relayResultKind = 'relay-image-result-v1';

/** Text output is capped at 50 KiB / 2000 lines; a larger result is retained whole in a private local file. */
export async function renderRelayResult(value: unknown, resultRoot = join(tmpdir(), 'mcp-relay-results'), indent: number | undefined = 2): Promise<RelayRendered> {
  const full = JSON.stringify(value, null, indent);
  const text = new TextDecoder().decode(Buffer.from(full.split('\n').slice(0, 2000).join('\n')).subarray(0, 50 * 1024), { stream: true });
  if (text !== full) {
    await mkdir(resultRoot, { recursive: true, mode: 0o700 });
    const path = join(resultRoot, `${randomUUID()}.json`); await writeFile(path, full, { mode: 0o600 });
    return { text: `${text}\n[Truncated. Full result: ${path}]`, details: { resultPath: path }, resultPath: path };
  }
  return { text, details: value };
}

/**
 * An image-bearing result: the delivery identity leads the text (so it stays
 * model-visible even when command output exceeds the text bound), the rendered
 * result follows, and the image rides as its own block. Execution failure and
 * delivery failure both make the result an error without discarding the image.
 */
async function imageResult(value: Record<string, unknown>, delivery: ImageResult, executionFailed = false): Promise<RelayCallResult> {
  const { content: image, ...imageDelivery } = delivery;
  const { imageDelivery: _, ...rest } = value;
  const rendered = await renderRelayResult(rest);
  const failed = executionFailed || !['attached', 'pending', 'not-requested'].includes(delivery.status);
  return {
    text: `${JSON.stringify({ imageDelivery, executionFailed })}\n${rendered.text}`,
    details: { kind: relayResultKind, isError: failed, result: rendered.details, imageDelivery },
    ...(rendered.resultPath ? { resultPath: rendered.resultPath } : {}),
    isError: failed, imageDelivery, ...(image ? { image } : {}),
  };
}

/**
 * One relay call: validate the raw input against the strict contract (even
 * when the runtime validated already), dispatch to the manager, render the
 * result. A run whose execution was refused, uncertain or exited nonzero is
 * an error result, as is a run or image whose delivery failed; the front end
 * decides how its runtime signals that. The manager may be given as a getter
 * so that an invalid call creates nothing.
 */
export async function relayCall(host: RelayManager | (() => RelayManager), raw: unknown, options: { signal?: AbortSignal; toolCallId?: string } = {}): Promise<RelayCallResult> {
  validateRelayInput(raw); // Invalid input never obtains a manager: a getter is only called past this point.
  const manager = typeof host === 'function' ? host() : host;
  const { signal, toolCallId } = options;
  let value: unknown;
  switch (raw.action) {
    case 'acquisition-capabilities': value = await manager.acquisitionCapabilities(signal, raw.instance); break;
    case 'console-resolve': value = await manager.consoleResolve(signal, raw.guest); break;
    case 'console-open': value = await manager.consoleOpen(raw, signal); break;
    case 'console-cancel': value = await manager.consoleCancel(raw, signal); break;
    case 'search': value = await manager.search({ name: raw.name, os: raw.os, ...(raw.instance === undefined ? {} : { instance: raw.instance }) }, signal, toolCallId); break;
    case 'probe': value = await manager.probe(raw.scope, raw.guest, raw.instance); break;
    case 'acquire': {
      const { action: _, ...input } = raw;
      value = await manager.acquire(input, signal); break;
    }
    case 'stage': {
      const { action: _, ...input } = raw;
      value = await manager.stage(input, signal); break;
    }
    case 'run': {
      const { action: _, reason: because, ...input } = raw;
      const execution = await manager.run({ ...input, ...(because === undefined ? {} : { because }) }, signal);
      const failed = execution.outcome.kind !== 'completed' || execution.outcome.exitStatus.code !== 0 || !!execution.outcome.exitStatus.signal;
      if ('imageDelivery' in execution) return imageResult(execution, execution.imageDelivery, failed);
      const rendered = await renderRelayResult(execution);
      return { ...rendered, isError: failed };
    }
    case 'image': return imageResult({}, await manager.image(raw.target, signal, raw.guest));
    case 'extract': value = await manager.extract(raw.names, signal, raw.guest); break;
    case 'finish': value = await manager.finish(signal, raw.guest); break;
    case 'release': {
      // Releasing nothing is an error result, so it never reads as a completed release.
      const released = await manager.release(raw.guest);
      return { ...(await renderRelayResult(released)), isError: 'ownedLease' in released && released.ownedLease === false };
    }
  }
  return { ...(await renderRelayResult(value)), isError: false };
}
