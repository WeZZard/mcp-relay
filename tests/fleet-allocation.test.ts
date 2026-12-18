import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RelayManager, type AcquireInput, type ManagerOptions } from '../src/manager.js';
import { MachineServiceError, type VmBackend, type VmLease } from '../src/machine-service.js';
import { validateRelayInput, toolInputSchema } from '../src/schema.js';
import { relayCall, relayToolInput, relayToolInputSchema, relayTools } from '../src/surface.js';
import { Registry } from '../src/registry.js';
import type { Advertised } from '../src/mdns.js';

/**
 * Fleet allocation, isolation, and fail-fast admission tests (DC-97, DC-98, DC-99).
 * Uses only in-memory fake backends and the injected Bonjour discovery seam
 * under neutral host names (mac-control, mac-a, mac-b, mac-c) and loopback
 * origins so MCP_RELAY_ISOLATED=1 is respected completely.
 */

const registryText = '## Using VMs\n\n| Machine | OS | Task Name | Agent | Project | Start Date |\n| -- | -- | -- | -- | -- | -- |\n\n## End\n';

const acquisitionCapabilitiesPayload = {
  schemaVersion: 1,
  options: {
    vnc: {
      default: false,
      backends: {
        linux: { available: false },
        macos: { available: false },
      },
    },
  },
};

const ALL_CAPABILITIES = [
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
] as const;

interface OfferSpec {
  image: string;
  kind: 'macos' | 'linux';
  software: Record<string, string>;
  acquirable?: boolean;
}

interface TelemetryState {
  cpu_busy_pct: number;
  ci_runner_busy: boolean;
  thermal_state: 'nominal' | 'fair' | 'serious' | 'critical';
}

interface DurableLeaseRecord {
  name: string;
  lease_id: string;
  purpose: string;
  isolation: 'shared' | 'exclusive';
  workspace: string;
  created_at: number;
  ttl_hours: number;
  ttl_expires_at: number;
}

interface VirtualLeaseRecord extends VmLease {
  kind: 'virtual';
  isolation: 'shared' | 'exclusive';
  machine_id: string;
}

interface FleetNodeOptions {
  origin: string;
  machine_id: string;
  name: string;
  role: 'control' | 'worker';
  offers?: OfferSpec[];
  durable?: {
    name: string;
    software: Record<string, string>;
  };
  imagesFail503?: boolean;
  telemetry?: Partial<TelemetryState>;
  maxMacosRunning?: number;
  foreignMacosGuests?: number;
  onAcquire?: (body: Record<string, unknown>) => Promise<void> | void;
  root: string;
}

function createFleetNode(options: FleetNodeOptions) {
  const virtualLeases = new Map<string, VirtualLeaseRecord>();
  const acquireBodies: Array<Record<string, unknown>> = [];
  const calls: string[] = [];

  const state = {
    name: options.name,
    machine_id: options.machine_id,
    role: options.role,
    offers: options.offers ?? [],
    durable: options.durable,
    durableLease: undefined as DurableLeaseRecord | undefined,
    imagesFail503: options.imagesFail503 ?? false,
    foreignMacosGuests: options.foreignMacosGuests ?? 0,
    telemetry: {
      cpu_busy_pct: options.telemetry?.cpu_busy_pct ?? 5,
      ci_runner_busy: options.telemetry?.ci_runner_busy ?? false,
      thermal_state: options.telemetry?.thermal_state ?? 'nominal',
    } satisfies TelemetryState,
    onAcquire: options.onAcquire,
  };

  const maxMacosRunning = options.maxMacosRunning ?? (state.offers.some(o => o.kind === 'macos') ? 2 : 0);

  const durableRecord = () => {
    if (!state.durable) return undefined;
    const lease = state.durableLease;
    return {
      name: state.durable.name,
      kind: 'durable' as const,
      instance: state.name,
      machine_id: options.machine_id,
      state: lease ? 'leased' : 'available',
      lease_id: lease?.lease_id ?? null,
      purpose: lease?.purpose ?? null,
      isolation: lease?.isolation ?? null,
      image: null,
      image_kind: null,
      created_at: lease?.created_at ?? null,
      ttl_hours: lease?.ttl_hours ?? null,
      ttl_expires_at: lease?.ttl_expires_at ?? null,
      ttl_hours_remaining: lease ? lease.ttl_hours : null,
      grace_until: null,
      warned: false,
      env: lease ? 'none' : null,
      ip: null,
      cpu: 10,
      memory_mb: 65536,
      disk_gb: 512,
      configuration: null,
      workspace: lease?.workspace ?? null,
      warnings: [],
      capabilities: {
        schema_version: 1,
        software: state.durable.software,
        ci_runner: { present: true, busy: state.telemetry.ci_runner_busy, name: 'runner' },
        permissions: {
          screen_recording: 'denied',
          accessibility: 'denied',
          post_event: 'denied',
        },
      },
    };
  };

  const activeIsolationSummary = () => {
    const activePurposes = [
      ...(state.durableLease ? [state.durableLease.purpose] : []),
      ...[...virtualLeases.values()].map(l => l.purpose),
    ];
    const exclusiveLeaseId =
      state.durableLease?.isolation === 'exclusive'
        ? state.durableLease.lease_id
        : [...virtualLeases.values()].find(l => l.isolation === 'exclusive')?.lease_id ?? null;
    const activeCount = activePurposes.length;
    const mode = exclusiveLeaseId ? 'exclusive' : activeCount > 0 ? 'shared' : 'idle';
    return {
      mode,
      exclusive: Boolean(exclusiveLeaseId),
      exclusive_lease_id: exclusiveLeaseId,
      shared_lease_count: exclusiveLeaseId ? 0 : activeCount,
      shared_count: exclusiveLeaseId ? 0 : activeCount,
      foreign_macos_guests: state.foreignMacosGuests,
      active_purposes: activePurposes,
    };
  };

  const buildMachinesMap = () => {
    const machines: Record<string, unknown> = {};
    if (state.durable) {
      machines[state.durable.name] = durableRecord();
    }
    for (const [vm, lease] of virtualLeases) {
      machines[vm] = {
        ...lease,
        ttl_hours_remaining: 1,
        actually_running: true,
      };
    }
    return machines;
  };

  const buildOffers = () =>
    state.offers.map(offer => {
      const running = [...virtualLeases.values()].filter(l => l.image === offer.image).length;
      const acquirable = offer.acquirable ?? true;
      return {
        kind: 'virtual' as const,
        image: offer.image,
        image_kind: offer.kind,
        os: offer.kind,
        base_available: true,
        acquirable,
        concurrency: {
          running,
          limit: 2,
          acquirable,
        },
        capabilities: {
          schema_version: 1,
          software: offer.software,
        },
      };
    });

  const backend: VmBackend = {
    baseUrl: options.origin,
    health: async () => {
      calls.push('health');
      return {
        ok: true,
        service: 'machine-service',
        instance: state.name,
        machine_id: options.machine_id,
        role: state.role,
        kinds: [
          ...(state.durable ? ['durable'] : []),
          ...(state.offers.length > 0 ? ['virtual'] : []),
        ],
      } as any;
    },
    list: async () => {
      calls.push('list');
      const activeCount = virtualLeases.size + (state.durableLease ? 1 : 0);
      return {
        role: state.role,
        machines: buildMachinesMap(),
        offers: buildOffers(),
        resources: {
          logical_cpus: 10,
          memory_mb: 65536,
          memory_gib: 64,
          reserved_cpus: 0,
          reserved_memory_mb: 0,
          reserved_memory_gib: 0,
          macos_running: [...virtualLeases.values()].length,
          macos_limit: maxMacosRunning,
          host_macos_guests: [...virtualLeases.values()].length + state.foreignMacosGuests,
          foreign_macos_guests: state.foreignMacosGuests,
          cpu_cores: 10,
          max_macos_running: maxMacosRunning,
          active_leases: activeCount,
        },
        isolation_state: activeIsolationSummary(),
        telemetry: { ...state.telemetry },
        limits: { max_macos_running: maxMacosRunning, grace_hours: 1 },
        pilot_repo: '',
        port: Number(new URL(options.origin).port),
      } as any;
    },
    images: async () => {
      calls.push('images');
      if (state.imagesFail503) {
        throw new MachineServiceError(
          'machine-service /images: HTTP 503: image catalog unavailable',
          503,
          JSON.stringify({ error: 'image catalog unavailable' }),
        );
      }
      const images: Record<string, unknown> = {};
      for (const offer of state.offers) {
        const running = [...virtualLeases.values()].filter(l => l.image === offer.image).length;
        images[offer.image] = {
          kind: offer.kind,
          base_available: true,
          concurrency: {
            running,
            limit: 2,
            acquirable: offer.acquirable ?? true,
          },
          capabilities: {
            schema_version: 1,
            software: offer.software,
          },
        };
      }
      const macosRunning = [...virtualLeases.values()].filter(l => l.image_kind === 'macos').length;
      return {
        images,
        capacity: { macos_running: macosRunning, macos_limit: maxMacosRunning },
        catalog: { status: 'current', generation: 1 },
      } as any;
    },
    applications: async () => {
      calls.push('applications');
      if (state.imagesFail503) {
        throw new MachineServiceError(
          'machine-service /applications: HTTP 503: image catalog unavailable',
          503,
          JSON.stringify({ error: 'image catalog unavailable' }),
        );
      }
      return {
        schemaVersion: 1,
        images: state.offers.map(offer => ({
          image: offer.image,
          os: offer.kind,
          architecture: 'arm64',
          applications: offer.software.xcode
            ? [{ id: 'bundle:com.apple.dt.Xcode', name: 'Xcode', aliases: [], version: offer.software.xcode }]
            : [],
        })),
      };
    },
    acquisitionCapabilities: async () => {
      calls.push('acquisition-capabilities');
      return acquisitionCapabilitiesPayload;
    },
    get: async name => {
      calls.push(`get ${name}`);
      if (state.durable && name === state.durable.name) {
        return durableRecord() as any;
      }
      const lease = virtualLeases.get(name);
      if (!lease) {
        throw new MachineServiceError(`machine-service /machines/${name}: HTTP 404`, 404);
      }
      return {
        ...lease,
        ttl_hours_remaining: 1,
        actually_running: true,
      } as any;
    },
    acquire: async body => {
      const payload = body as unknown as Record<string, unknown>;
      calls.push(`acquire ${String(payload.machine ?? payload.image ?? 'unknown')}`);
      acquireBodies.push(structuredClone(payload));

      if (state.onAcquire) {
        await state.onAcquire(payload);
      }

      const isolation = (payload.isolation === 'exclusive' ? 'exclusive' : 'shared') as 'shared' | 'exclusive';

      if (state.role === 'control' && isolation === 'exclusive' && payload.allow_control !== true) {
        throw new MachineServiceError(
          'machine-service /acquire: HTTP 409: control host refuses unpinned exclusive lease',
          409,
          JSON.stringify({
            code: 'ROLE_CONTROL_EXCLUDED',
            error: 'control host refuses unpinned exclusive lease',
            retryable: false,
          }),
        );
      }

      if (
        isolation === 'exclusive' &&
        (state.telemetry.ci_runner_busy ||
          state.telemetry.cpu_busy_pct >= 60 ||
          state.telemetry.thermal_state === 'serious' ||
          state.telemetry.thermal_state === 'critical')
      ) {
        const code = state.telemetry.ci_runner_busy ? 'CI_RUNNER_BUSY' : 'TELEMETRY_UNHEALTHY';
        throw new MachineServiceError(
          `machine-service /acquire: HTTP 409: ${code}`,
          409,
          JSON.stringify({
            code,
            error: 'host telemetry unhealthy for exclusive lease',
            retryable: true,
            retry_after_seconds: 30,
          }),
        );
      }

      const summary = activeIsolationSummary();
      if (summary.exclusive || (isolation === 'exclusive' && (virtualLeases.size > 0 || state.durableLease))) {
        throw new MachineServiceError(
          'machine-service /acquire: HTTP 409: exclusive lease held',
          409,
          JSON.stringify({
            code: 'EXCLUSIVE_LEASE_HELD',
            error: 'exclusive lease held',
            retryable: true,
            retry_after_seconds: 30,
          }),
        );
      }

      const now = Math.floor(Date.now() / 1000);
      const ttlHours = typeof payload.ttl_hours === 'number' ? payload.ttl_hours : 1;
      const purpose = String(payload.purpose ?? 'task');

      if (payload.machine || (state.durable && !payload.image)) {
        if (!state.durable || (payload.machine && payload.machine !== state.durable.name)) {
          throw new MachineServiceError(
            `machine-service /acquire: HTTP 404: unknown durable machine ${String(payload.machine)}`,
            404,
          );
        }
        if (state.durableLease) {
          throw new MachineServiceError(
            `machine-service /acquire: HTTP 409: durable machine leased: ${state.durable.name}`,
            409,
            JSON.stringify({
              code: 'EXCLUSIVE_LEASE_HELD',
              error: `durable machine leased: ${state.durable.name}`,
              retryable: true,
              retry_after_seconds: 30,
            }),
          );
        }
        const leaseId = `lease-${randomUUID().replaceAll('-', '')}`;
        const workspace = join(options.root, 'durable-workspaces', state.durable.name, leaseId);
        await mkdir(join(workspace, 'work'), { recursive: true });
        state.durableLease = {
          name: state.durable.name,
          lease_id: leaseId,
          purpose,
          isolation,
          workspace,
          created_at: now,
          ttl_hours: ttlHours,
          ttl_expires_at: now + ttlHours * 3600,
        };
        return durableRecord() as any;
      }

      const image = String(payload.image);
      const offer = state.offers.find(o => o.image === image);
      if (!offer) {
        throw new MachineServiceError(`machine-service /acquire: HTTP 404: image unavailable: ${image}`, 404);
      }
      const running = [...virtualLeases.values()].filter(l => l.image === image).length;
      if (running >= 2) {
        throw new MachineServiceError(
          `machine-service /acquire: HTTP 409: VM limit reached (2/2)`,
          409,
          JSON.stringify({
            code: 'CAPACITY_BUSY',
            error: 'VM limit reached (2/2)',
            retryable: true,
            retry_after_seconds: 30,
          }),
        );
      }

      const vmName = `pilot-${purpose}`;
      const lease: VirtualLeaseRecord = {
        kind: 'virtual',
        vm: vmName,
        purpose,
        image,
        image_kind: offer.kind,
        env: String(payload.env ?? 'none'),
        state: 'running',
        isolation,
        machine_id: options.machine_id,
        lease_id: `lease-${randomUUID().replaceAll('-', '')}`,
        created_at: now,
        ttl_expires_at: now + ttlHours * 3600,
        grace_until: null,
        warned: false,
        ip: null,
        cpu: 4,
        memory_mb: 8192,
        disk_gb: 64,
      };
      virtualLeases.set(vmName, lease);
      return lease as any;
    },
    heartbeat: async (name, body) => {
      calls.push(`heartbeat ${name}`);
      const ttlHours = body?.ttl_hours ?? 1;
      if (state.durable && name === state.durable.name && state.durableLease) {
        state.durableLease.ttl_expires_at = Math.floor(Date.now() / 1000) + ttlHours * 3600;
        return { ...durableRecord(), ttl_hours_remaining: ttlHours } as any;
      }
      const lease = virtualLeases.get(name);
      if (!lease) throw new MachineServiceError(`machine-service /machines/${name}/heartbeat: HTTP 404`, 404);
      lease.ttl_expires_at = Math.floor(Date.now() / 1000) + ttlHours * 3600;
      return { ...lease, ttl_hours_remaining: ttlHours } as any;
    },
    release: async (name, body) => {
      calls.push(`release ${name}`);
      if (state.durable && name === state.durable.name) {
        const leaseId = state.durableLease?.lease_id ?? 'released';
        const workspace = state.durableLease?.workspace ?? '';
        state.durableLease = undefined;
        if (workspace) await rm(workspace, { recursive: true, force: true });
        return {
          name,
          lease_id: leaseId,
          released: true,
          reason: body?.reason ?? 'released',
          hygiene: {
            lease_id: leaseId,
            name,
            stopped: [],
            swept: [],
            failures: [],
            workspace: { path: workspace, kept: false, removed: true },
          },
        } as any;
      }
      virtualLeases.delete(name);
      return { vm: name, released: true, reason: body?.reason ?? 'released' } as any;
    },
    exec: async () => {
      throw new Error('unused in fleet allocation test');
    },
    push: async () => {
      throw new Error('unused in fleet allocation test');
    },
    pull: async () => {
      throw new Error('unused in fleet allocation test');
    },
  };

  return { backend, state, calls, acquireBodies, leases: virtualLeases };
}

interface FleetSetupOptions {
  macCImagesFail503?: boolean;
  macBOnAcquire?: (body: Record<string, unknown>) => Promise<void> | void;
  macATelemetry?: Partial<TelemetryState>;
  macBTelemetry?: Partial<TelemetryState>;
  macAForeignMacosGuests?: number;
  singleWorkerMode?: boolean;
  singleDurableMode?: boolean;
}

async function createFleetFixture(t: TestContext, options: FleetSetupOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relay-fleet-allocation-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registryPath = join(root, 'AGENTS.md');
  await writeFile(registryPath, registryText);

  const macControl = createFleetNode({
    root,
    origin: 'http://127.0.0.1:7100',
    machine_id: 'id-mac-control',
    name: 'mac-control',
    role: 'control',
    offers: options.singleWorkerMode
      ? []
      : [
          { image: 'macos26', kind: 'macos', software: { xcode: '26.2', simctl: '26.2', cua_driver: '0.19.3' } },
          { image: 'ubuntu2404', kind: 'linux', software: { cua_driver: '0.19.3' } },
        ],
  });

  const macA = createFleetNode({
    root,
    origin: 'http://127.0.0.1:7101',
    machine_id: 'id-mac-a',
    name: 'mac-a',
    role: 'worker',
    telemetry: options.macATelemetry,
    foreignMacosGuests: options.macAForeignMacosGuests,
    offers: [
      { image: 'macos26', kind: 'macos', software: { xcode: '26.2', simctl: '26.2', cua_driver: '0.19.3' } },
      { image: 'ubuntu2404', kind: 'linux', software: { cua_driver: '0.19.3' } },
    ],
  });

  const macB = createFleetNode({
    root,
    origin: 'http://127.0.0.1:7102',
    machine_id: 'id-mac-b',
    name: 'mac-b',
    role: 'worker',
    telemetry: options.macBTelemetry,
    durable: { name: 'mac-b', software: { xcode: '26.2', simctl: '26.2', cua_driver: '0.19.3' } },
    onAcquire: options.macBOnAcquire,
  });

  const macC = createFleetNode({
    root,
    origin: 'http://127.0.0.1:7103',
    machine_id: 'id-mac-c',
    name: 'mac-c',
    role: 'worker',
    durable: { name: 'mac-c', software: { xcode: '26.2', simctl: '26.2', cua_driver: '0.19.3' } },
    imagesFail503: options.macCImagesFail503,
  });

  const activeNodes = options.singleDurableMode
    ? [macControl, macB]
    : options.singleWorkerMode
      ? [macControl, macA]
      : [macControl, macA, macB, macC];
  const backends = new Map(activeNodes.map(node => [node.backend.baseUrl, node.backend]));
  const advertised = (name: string, machine_id: string, port: number): Advertised => ({
    name,
    instance: name,
    machine_id,
    host: `${name}.local`,
    address: '127.0.0.1',
    port,
    txt: { txtvers: '1', instance: name, machine_id },
  });

  const browse = async () =>
    activeNodes.map(node =>
      advertised(node.state.name, node.state.machine_id, Number(new URL(node.backend.baseUrl).port)),
    );

  const durableBackend = (origin: string): VmBackend =>
    backends.get(origin) ??
    ({
      baseUrl: origin,
      health: async () => {
        throw new MachineServiceError(`machine-service /health: request failed: connect ECONNREFUSED ${origin}`);
      },
    } as unknown as VmBackend);

  const sessionId = randomUUID();
  const make = (patch: Partial<ManagerOptions> = {}) =>
    new RelayManager({
      sessionId,
      stateRoot: join(root, 'state'),
      tartHome: join(root, 'tart'),
      tartPath: join(root, 'no-tart'),
      outputRoot: join(root, 'packages'),
      registry: new Registry(registryPath),
      vm: macControl.backend,
      discovery: 'bonjour',
      bonjourBrowse: browse,
      durableBackend,
      secondLookMs: 0,
      localTart: true,
      verifyDestroyed: async name => !macControl.leases.has(name),
      heartbeatMs: 60000,
      ...patch,
    } as ManagerOptions);

  const manager = make();
  t.after(() => manager.cleanup('test teardown').catch(() => {}));

  return { root, registryPath, manager, make, macControl, macA, macB, macC };
}

function parseJsonError(error: unknown): any {
  assert.ok(error instanceof Error, `Expected Error, got ${String(error)}`);
  return JSON.parse(error.message);
}

test('schema and input validation: toolInputSchema("acquire") and validateRelayInput enforce require, isolation, and exclusivity (DC-97)', async () => {
  const schema = toolInputSchema('acquire') as Record<string, any>;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    assert.ok(!(combinator in schema), `toolInputSchema('acquire') must not expose root ${combinator}`);
  }
  const properties = schema.properties as Record<string, any>;
  for (const key of ['require', 'isolation', 'image', 'machine', 'instance', 'vnc', 'label', 'extractions']) {
    assert.ok(key in properties, `acquire schema must include property ${key}`);
  }

  const acquireTool = relayTools.find(tool => tool.name === 'relay_acquire');
  assert.ok(acquireTool, 'relay_acquire must exist in relayTools');
  const toolSchema = relayToolInputSchema(acquireTool) as Record<string, any>;
  assert.equal(toolSchema.type, 'object');
  assert.equal(toolSchema.additionalProperties, false);
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    assert.ok(!(combinator in toolSchema), `relayToolInputSchema('relay_acquire') must not expose root ${combinator}`);
  }
  assert.ok('require' in (toolSchema.properties as object));
  assert.ok('isolation' in (toolSchema.properties as object));
  assert.deepEqual(
    relayToolInput('relay_acquire', { label: 'ios', require: ['xcode', 'simctl'], isolation: 'exclusive', extractions: [] }),
    { action: 'acquire', label: 'ios', require: ['xcode', 'simctl'], isolation: 'exclusive', extractions: [] },
  );

  const validInputs: unknown[] = [
    { action: 'acquire', require: ['xcode'], extractions: [] },
    { action: 'acquire', label: 'ios', require: ['xcode'], isolation: 'exclusive', extractions: [] },
    { action: 'acquire', label: 'ios', require: ['xcode', 'simctl'], instance: 'mac-b', extractions: [] },
    { action: 'acquire', label: 'vm', image: 'macos26', isolation: 'exclusive', extractions: [] },
    { action: 'acquire', label: 'mac', machine: 'mac-b', isolation: 'exclusive', extractions: [] },
    { action: 'acquire', label: 'ios-shared', require: ['xcode'], isolation: 'shared', extractions: [] },
    { action: 'acquire', label: 'vm-shared', image: 'ubuntu2404', isolation: 'shared', extractions: [] },
    { action: 'acquire', label: 'mac-shared', machine: 'mac-b', isolation: 'shared', extractions: [] },
    { action: 'acquire', label: 'all-caps', require: [...ALL_CAPABILITIES], extractions: [] },
  ];
  for (const valid of validInputs) {
    assert.doesNotThrow(() => validateRelayInput(valid), JSON.stringify(valid));
  }

  const invalidInputs: unknown[] = [
    { action: 'acquire', label: 'none', extractions: [] },
    { action: 'acquire', label: 'pair-ir', image: 'macos26', require: ['xcode'], extractions: [] },
    { action: 'acquire', label: 'pair-mr', machine: 'mac-b', require: ['xcode'], extractions: [] },
    { action: 'acquire', label: 'pair-im', image: 'macos26', machine: 'mac-b', extractions: [] },
    { action: 'acquire', label: 'triple', image: 'macos26', machine: 'mac-b', require: ['xcode'], extractions: [] },
    { action: 'acquire', label: 'empty-req', require: [], extractions: [] },
    { action: 'acquire', label: 'unknown-cap', require: ['simulator'], extractions: [] },
    { action: 'acquire', label: 'removed-ci-idle', require: ['ci-idle'], extractions: [] },
    { action: 'acquire', label: 'bad-iso', image: 'macos26', isolation: 'dedicated', extractions: [] },
    { action: 'acquire', label: 'bad-iso-req', require: ['xcode'], isolation: 'dedicated', extractions: [] },
    { action: 'acquire', label: 'machine-instance', machine: 'mac-b', instance: 'mac-b', extractions: [] },
    { action: 'acquire', label: 'require-vnc', require: ['xcode'], vnc: true, extractions: [] },
    { action: 'acquire', label: 'machine-vnc', machine: 'mac-b', vnc: true, extractions: [] },
  ];
  for (const invalid of invalidInputs) {
    assert.throws(() => validateRelayInput(invalid), JSON.stringify(invalid));
    let obtained = 0;
    await assert.rejects(
      relayCall(() => {
        obtained++;
        return {} as RelayManager;
      }, invalid),
      /Invalid relay input/,
    );
    assert.equal(obtained, 0, `invalid input must refuse before constructing manager: ${JSON.stringify(invalid)}`);
  }
});

test('relay_probe(scope="host") exposes full fleet visibility and keeps mac-c reachable with durable machines when images() throws HTTP 503 (DC-76, DC-98)', async t => {
  const f = await createFleetFixture(t, { macCImagesFail503: true });

  const probe = (await f.manager.probe('host')) as any;
  assert.equal(probe.relay.reachable, true);
  assert.equal(probe.relay.instances.length, 4);

  const byName = new Map<string, any>(probe.relay.instances.map((inst: any) => [inst.instance, inst]));
  for (const name of ['mac-control', 'mac-a', 'mac-b', 'mac-c']) {
    const inst = byName.get(name);
    assert.ok(inst, `missing instance ${name} in relay_probe(scope="host")`);
    assert.equal(inst.reachable, true, `${name} must be reachable`);
    assert.ok('role' in inst && inst.role !== undefined, `${name} missing role`);
    assert.ok('machines' in inst && inst.machines !== undefined, `${name} missing machines`);
    assert.ok('offers' in inst && Array.isArray(inst.offers), `${name} missing offers array`);
    assert.ok('resources' in inst && inst.resources !== undefined, `${name} missing resources`);
    assert.ok('isolationState' in inst && inst.isolationState !== undefined, `${name} missing isolationState`);
    assert.ok('telemetry' in inst && inst.telemetry !== undefined, `${name} missing telemetry`);
  }

  assert.equal(byName.get('mac-control').role, 'control');
  assert.equal(byName.get('mac-control').offers.length, 2);
  assert.equal(byName.get('mac-a').role, 'worker');
  assert.equal(byName.get('mac-a').offers.length, 2);
  assert.equal(byName.get('mac-b').role, 'worker');
  assert.equal(byName.get('mac-b').offers.length, 0);
  assert.equal(byName.get('mac-b').machines['mac-b']?.kind, 'durable');

  const probedMacC = byName.get('mac-c');
  assert.equal(probedMacC.role, 'worker');
  assert.equal(probedMacC.reachable, true);
  assert.equal(probedMacC.offers.length, 0);
  assert.equal(probedMacC.machines['mac-c']?.kind, 'durable');

  const viaTool = await relayCall(f.manager, { action: 'probe', scope: 'host' });
  assert.equal(viaTool.isError, false);
  const parsed = JSON.parse(viaTool.text);
  assert.equal(parsed.relay.reachable, true);
  assert.equal(parsed.relay.instances.find((i: any) => i.instance === 'mac-c')?.reachable, true);
});

test('worker-first and scarcity-aware placement keeps VM workers free, protects control hosts, and honors explicit pinning (DC-97, DC-98)', async t => {
  const f = await createFleetFixture(t);

  // 1st require: ['xcode'], isolation: 'exclusive' -> durable-only worker mac-b
  const first = (await f.manager.acquire({
    label: 'ios-1',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(first.kind, 'durable');
  assert.equal(first.machine, 'mac-b');
  assert.equal(first.chosen?.instance, 'mac-b');
  assert.equal(f.macB.acquireBodies.length, 1);
  assert.equal(f.macB.acquireBodies[0].isolation, 'exclusive');
  assert.notEqual(f.macB.acquireBodies[0].allow_control, true);
  assert.equal(f.macA.acquireBodies.length, 0);
  assert.equal(f.macControl.acquireBodies.length, 0);

  // 2nd require: ['xcode'], isolation: 'exclusive' -> durable-only worker mac-c (leaves mac-a free)
  const second = (await f.manager.acquire({
    label: 'ios-2',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(second.kind, 'durable');
  assert.equal(second.machine, 'mac-c');
  assert.equal(second.chosen?.instance, 'mac-c');
  assert.equal(f.macC.acquireBodies.length, 1);
  assert.equal(f.macC.acquireBodies[0].isolation, 'exclusive');
  assert.notEqual(f.macC.acquireBodies[0].allow_control, true);
  assert.equal(f.macA.acquireBodies.length, 0);

  // 3rd image: 'macos26', isolation: 'exclusive' -> VM worker mac-a (not mac-control)
  const third = (await f.manager.acquire({
    label: 'vm-macos',
    image: 'macos26',
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(third.kind, 'virtual');
  assert.equal(third.chosen?.instance, 'mac-a');
  assert.equal(f.macA.acquireBodies.length, 1);
  assert.equal(f.macA.acquireBodies[0].isolation, 'exclusive');
  assert.notEqual(f.macA.acquireBodies[0].allow_control, true);
  assert.equal(f.macControl.acquireBodies.length, 0);

  await f.manager.release(first.guest);
  await f.manager.release(second.guest);
  await f.manager.release(third.guest);
  assert.equal(f.manager.status().guests.length, 0);

  // Shared ubuntu2404 prefers idle worker mac-a over mac-control
  const sharedOnWorker = (await f.manager.acquire({
    label: 'linux-worker',
    image: 'ubuntu2404',
    isolation: 'shared',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(sharedOnWorker.kind, 'virtual');
  assert.equal(sharedOnWorker.chosen?.instance, 'mac-a');
  assert.equal(f.macControl.acquireBodies.length, 0);
  await f.manager.release(sharedOnWorker.guest);

  // When mac-a is exclusively locked, shared ubuntu2404 overflows cleanly onto mac-control
  const lockA = (await f.manager.acquire({
    label: 'lock-a',
    image: 'macos26',
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(lockA.chosen?.instance, 'mac-a');

  const overflowShared = (await f.manager.acquire({
    label: 'linux-overflow',
    image: 'ubuntu2404',
    isolation: 'shared',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(overflowShared.kind, 'virtual');
  assert.equal(overflowShared.chosen?.instance, 'mac-control');
  assert.equal(f.macControl.acquireBodies.at(-1)?.image, 'ubuntu2404');
  assert.equal(f.macControl.acquireBodies.at(-1)?.isolation, 'shared');

  await f.manager.release(overflowShared.guest);
  await f.manager.release(lockA.guest);

  // Explicit pinning to mac-control with exclusive isolation passes allow_control: true
  const pinnedControl = (await f.manager.acquire({
    label: 'pinned-ctrl',
    image: 'macos26',
    instance: 'mac-control',
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(pinnedControl.kind, 'virtual');
  assert.equal(pinnedControl.chosen?.instance, 'mac-control');
  assert.equal(f.macControl.acquireBodies.at(-1)?.allow_control, true);
  assert.equal(f.macControl.acquireBodies.at(-1)?.isolation, 'exclusive');

  await f.manager.release(pinnedControl.guest);
  assert.equal(f.macControl.leases.size, 0);
  assert.equal(f.manager.status().guests.length, 0);
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
});

test('occupied workers fail fast with CAPACITY_BUSY without leaking guests or registry rows, and recover immediately on release (DC-97, DC-99)', async t => {
  const f = await createFleetFixture(t);

  const g1 = (await f.manager.acquire({
    label: 'occ-1',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  const g2 = (await f.manager.acquire({
    label: 'occ-2',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  const g3 = (await f.manager.acquire({
    label: 'occ-3',
    image: 'macos26',
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(g1.chosen?.instance, 'mac-b');
  assert.equal(g2.chosen?.instance, 'mac-c');
  assert.equal(g3.chosen?.instance, 'mac-a');
  assert.equal(f.manager.status().guests.length, 3);

  const registryBefore = await readFile(f.registryPath, 'utf8');
  let caught: unknown;
  const startedAt = Date.now();
  await assert.rejects(
    f.manager.acquire({
      label: 'xcode-4th-refused',
      require: ['xcode'],
      isolation: 'exclusive',
      extractions: [],
      ttlHours: 1,
    } as AcquireInput),
    err => {
      caught = err;
      return true;
    },
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2000, `CAPACITY_BUSY must fail fast without a wait loop, took ${elapsedMs}ms`);

  const parsed = parseJsonError(caught);
  assert.equal(parsed.error?.code, 'CAPACITY_BUSY');
  assert.equal(parsed.error?.retryable, true);
  assert.equal(typeof parsed.error?.retryAfterSeconds, 'number');
  assert.ok(
    parsed.error.retryAfterSeconds >= 15 && parsed.error.retryAfterSeconds <= 60,
    `retryAfterSeconds out of [15, 60]: ${String(parsed.error.retryAfterSeconds)}`,
  );
  assert.ok(Array.isArray(parsed.error?.candidates));

  const candidatesByInstance = new Map<string, any>(
    parsed.error.candidates.map((c: any) => [c.instance, c]),
  );
  assert.match(String(candidatesByInstance.get('mac-control')?.reason), /ROLE_CONTROL_EXCLUDED/);
  for (const worker of ['mac-a', 'mac-b', 'mac-c']) {
    const candidate = candidatesByInstance.get(worker);
    assert.ok(candidate && typeof candidate.reason === 'string' && candidate.reason.length > 0, `expected busy reason for ${worker}`);
  }

  // Zero leaked guest slots or registry entries for the refused 4th task
  assert.equal(f.manager.status().guests.length, 3);
  assert.ok(!f.manager.status().guests.some(g => Boolean(g.guest?.includes('xcode-4th-refused'))));
  const registryAfter = await readFile(f.registryPath, 'utf8');
  assert.equal(registryAfter, registryBefore);
  assert.doesNotMatch(registryAfter, /xcode-4th-refused/);

  // Releasing mac-b allows the 4th acquire to succeed immediately on mac-b
  await f.manager.release(g1.guest);
  const g4 = (await f.manager.acquire({
    label: 'xcode-4th-retried',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;
  assert.equal(g4.kind, 'durable');
  assert.equal(g4.machine, 'mac-b');
  assert.equal(g4.chosen?.instance, 'mac-b');

  await f.manager.release(g2.guest);
  await f.manager.release(g3.guest);
  await f.manager.release(g4.guest);
  assert.equal(f.manager.status().guests.length, 0);
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
});

test('telemetry contention pre-flight blocks exclusive acquires with CAPACITY_BUSY while shared acquires succeed (DC-97, DC-98, DC-99)', async t => {
  const cases: Array<{ label: string; telemetry: Partial<TelemetryState>; expectedReason: RegExp }> = [
    { label: 'high-cpu', telemetry: { cpu_busy_pct: 72 }, expectedReason: /TELEMETRY_UNHEALTHY/ },
    { label: 'ci-runner-busy', telemetry: { ci_runner_busy: true }, expectedReason: /CI_RUNNER_BUSY|TELEMETRY_UNHEALTHY/ },
    { label: 'thermal-serious', telemetry: { thermal_state: 'serious' }, expectedReason: /TELEMETRY_UNHEALTHY/ },
  ];

  for (const scenario of cases) {
    await t.test(scenario.label, async t => {
      const f = await createFleetFixture(t, {
        singleWorkerMode: true,
        macATelemetry: scenario.telemetry,
      });

      let caught: unknown;
      const startedAt = Date.now();
      await assert.rejects(
        f.manager.acquire({
          label: `excl-${scenario.label}`,
          require: ['xcode'],
          isolation: 'exclusive',
          extractions: [],
          ttlHours: 1,
        } as AcquireInput),
        err => {
          caught = err;
          return true;
        },
      );
      assert.ok(Date.now() - startedAt < 2000);

      const parsed = parseJsonError(caught);
      assert.equal(parsed.error?.code, 'CAPACITY_BUSY');
      assert.equal(parsed.error?.retryable, true);
      const macACandidate = parsed.error?.candidates?.find((c: any) => c.instance === 'mac-a');
      assert.ok(macACandidate, `expected candidate entry for mac-a under ${scenario.label}`);
      assert.match(String(macACandidate.reason), scenario.expectedReason);
      assert.equal(f.manager.status().guests.length, 0);
      assert.equal(await readFile(f.registryPath, 'utf8'), registryText);

      const shared = (await f.manager.acquire({
        label: `shared-${scenario.label}`,
        require: ['xcode'],
        isolation: 'shared',
        extractions: [],
        ttlHours: 1,
      } as AcquireInput)) as any;
      assert.equal(shared.kind, 'virtual');
      assert.equal(shared.chosen?.instance, 'mac-a');
      await f.manager.release(shared.guest);
      assert.equal(f.manager.status().guests.length, 0);
      assert.equal(await readFile(f.registryPath, 'utf8'), registryText);

      // Image-based exclusive acquisition also respects telemetry contention while shared succeeds.
      let caughtImage: unknown;
      await assert.rejects(
        f.manager.acquire({
          label: `excl-img-${scenario.label}`,
          image: 'macos26',
          isolation: 'exclusive',
          extractions: [],
          ttlHours: 1,
        } as AcquireInput),
        err => {
          caughtImage = err;
          return true;
        },
      );
      const parsedImage = parseJsonError(caughtImage);
      assert.equal(parsedImage.error?.code, 'CAPACITY_BUSY');
      assert.equal(parsedImage.error?.retryable, true);

      const sharedImage = (await f.manager.acquire({
        label: `shared-img-${scenario.label}`,
        image: 'macos26',
        isolation: 'shared',
        extractions: [],
        ttlHours: 1,
      } as AcquireInput)) as any;
      assert.equal(sharedImage.kind, 'virtual');
      assert.equal(sharedImage.chosen?.instance, 'mac-a');
      await f.manager.release(sharedImage.guest);
      assert.equal(f.manager.status().guests.length, 0);
      assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
    });
  }
});

test('missing capability or image fails fast with non-retryable CAPABILITY_UNAVAILABLE and zero side effects (DC-99)', async t => {
  const f = await createFleetFixture(t);

  for (const [label, input] of [
    ['missing-capability', { label: 'need-unreal', require: ['unreal'], isolation: 'exclusive', extractions: [], ttlHours: 1 }],
    ['missing-image', { label: 'need-os', image: 'nonexistent-os', isolation: 'exclusive', extractions: [], ttlHours: 1 }],
  ] as const) {
    let caught: unknown;
    const startedAt = Date.now();
    await assert.rejects(
      f.manager.acquire(input as unknown as AcquireInput),
      err => {
        caught = err;
        return true;
      },
      label,
    );
    assert.ok(Date.now() - startedAt < 2000, `${label} must fail fast`);

    const parsed = parseJsonError(caught);
    assert.equal(parsed.error?.code, 'CAPABILITY_UNAVAILABLE', label);
    assert.equal(parsed.error?.retryable, false, label);
    assert.equal(f.macControl.acquireBodies.length, 0, `${label} must not call acquire on mac-control`);
    assert.equal(f.macA.acquireBodies.length, 0, `${label} must not call acquire on mac-a`);
    assert.equal(f.macB.acquireBodies.length, 0, `${label} must not call acquire on mac-b`);
    assert.equal(f.macC.acquireBodies.length, 0, `${label} must not call acquire on mac-c`);
    assert.equal(f.manager.status().guests.length, 0, `${label} must not leak guest slots`);
    assert.equal(await readFile(f.registryPath, 'utf8'), registryText, `${label} must not write registry`);
  }
});

test('atomic HTTP 409 race on durable mac-b fails over automatically to virtual macos26 on mac-a and releases cleanly (DC-97, DC-98)', async t => {
  let macBRaceTriggered = false;
  const f = await createFleetFixture(t, {
    macBOnAcquire: async () => {
      macBRaceTriggered = true;
      throw new MachineServiceError(
        'machine-service /acquire: HTTP 409: exclusive lease held on mac-b',
        409,
        JSON.stringify({
          code: 'EXCLUSIVE_LEASE_HELD',
          error: 'exclusive lease held on mac-b',
          retryable: true,
          retry_after_seconds: 25,
        }),
      );
    },
  });

  // Make mac-c unavailable for this race test so failover goes directly from durable mac-b to virtual macos26 on mac-a
  f.macC.state.durableLease = {
    name: 'mac-c',
    lease_id: 'other-lease-on-c',
    purpose: 'other-ci-job',
    isolation: 'exclusive',
    workspace: join(f.root, 'other-workspace'),
    created_at: Math.floor(Date.now() / 1000),
    ttl_hours: 1,
    ttl_expires_at: Math.floor(Date.now() / 1000) + 3600,
  };

  const acquired = (await f.manager.acquire({
    label: 'race-ios',
    require: ['xcode'],
    isolation: 'exclusive',
    extractions: [],
    ttlHours: 1,
  } as AcquireInput)) as any;

  assert.equal(macBRaceTriggered, true);
  assert.equal(f.macB.acquireBodies.length, 1);
  assert.equal(f.macA.acquireBodies.length, 1);
  assert.equal(f.macA.acquireBodies[0].image, 'macos26');
  assert.equal(f.macA.acquireBodies[0].isolation, 'exclusive');
  assert.equal(f.macControl.acquireBodies.length, 0);

  assert.equal(acquired.kind, 'virtual');
  assert.equal(acquired.chosen?.instance, 'mac-a');
  assert.equal(acquired.backend?.instance, 'mac-a');
  assert.equal(f.macA.leases.size, 1);
  assert.equal(f.macB.state.durableLease, undefined);
  assert.equal(f.manager.status().guests.length, 1);

  const released = await f.manager.release(acquired.guest);
  assert.equal(released.released, true);
  assert.equal(f.macA.leases.size, 0);
  assert.equal(f.manager.status().guests.length, 0);
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
});

test('omitting label defaults to guest-1 and status label/purpose follow guest (DC-102)', async t => {
  const f = await createFleetFixture(t, { singleWorkerMode: true });
  const acquired = (await f.manager.acquire({
    image: 'ubuntu2404',
    extractions: [],
    ttlHours: 1,
  })) as any;
  assert.equal(acquired.guest, 'guest-1');
  assert.match(acquired.purpose, /^relay-guest-/);
  const status = f.manager.guestStatus('guest-1');
  assert.equal(status.label, 'guest');
  await f.manager.release(acquired.guest);
  assert.equal(f.manager.status().guests.length, 0);
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
});

test('CI-busy capable durable Mac returns retryable CAPACITY_BUSY (CI_RUNNER_BUSY), not CAPABILITY_UNAVAILABLE (DC-102)', async t => {
  const f = await createFleetFixture(t, {
    singleDurableMode: true,
    macBTelemetry: { ci_runner_busy: true },
  });
  let caught: unknown;
  await assert.rejects(
    f.manager.acquire({
      require: ['xcode'],
      isolation: 'exclusive',
      extractions: [],
      ttlHours: 1,
    }),
    err => {
      caught = err;
      return true;
    },
  );
  const parsed = parseJsonError(caught);
  assert.equal(parsed.error?.code, 'CAPACITY_BUSY');
  assert.equal(parsed.error?.retryable, true);
  const macBCandidate = parsed.error?.candidates?.find((c: any) => c.instance === 'mac-b');
  assert.ok(macBCandidate);
  assert.match(String(macBCandidate.reason), /CI_RUNNER_BUSY/);
});

test('foreign_macos_guests blocks exclusive acquires with retryable CAPACITY_BUSY while shared succeeds (DC-102)', async t => {
  const f = await createFleetFixture(t, {
    singleWorkerMode: true,
    macAForeignMacosGuests: 1,
  });
  let caught: unknown;
  await assert.rejects(
    f.manager.acquire({
      image: 'ubuntu2404',
      isolation: 'exclusive',
      extractions: [],
      ttlHours: 1,
    }),
    err => {
      caught = err;
      return true;
    },
  );
  const parsed = parseJsonError(caught);
  assert.equal(parsed.error?.code, 'CAPACITY_BUSY');
  assert.equal(parsed.error?.retryable, true);
  const macACandidate = parsed.error?.candidates?.find((c: any) => c.instance === 'mac-a');
  assert.ok(macACandidate);
  assert.match(String(macACandidate.reason), /SHARED_LEASES_ACTIVE/);

  const shared = (await f.manager.acquire({
    image: 'ubuntu2404',
    isolation: 'shared',
    extractions: [],
    ttlHours: 1,
  })) as any;
  assert.equal(shared.chosen?.instance, 'mac-a');
  await f.manager.release(shared.guest);
  assert.equal(f.manager.status().guests.length, 0);
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText);
});
