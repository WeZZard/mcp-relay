/**
 * The host-agnostic core of mcp-relay: everything a front end needs to
 * offer the relay to an agent, with no dependency on any agent runtime. The
 * MCP server (`src/server.ts`) and any other runtime's binding are thin
 * wrappers over these exports.
 */
export { RelayManager, relayManagerFromProcess, instructions, GUEST_NAME, DEFAULT_AFTER_INTERVAL_MS } from './manager.js';
export type { ManagerOptions, ManagerSettings, ManagerBackend, AcquireInput, StageInput, RunInput, RunResult, Extraction, ExtractionResult, ConsoleAttemptInput, ConsoleOpenInput, GuestSelector, GuestStatus } from './manager.js';
export { Registry, RegistryError, resolveRegistry, validateRegistryText } from './registry.js';
export type { RegistryRow, RegistryOptions, RegistryResolution } from './registry.js';
export { relayContract, relayParameters, relayActions, validateRelayInput, toolInputSchema } from './schema.js';
export type { RelayInput, RelayAction } from './schema.js';
export { relayTools, relayToolInput, relayToolInputSchema, relayResultKind, relayJsonSchema, relayCall, renderRelayResult } from './surface.js';
export type { RelayTool, RelayToolAnnotations, RelayCallResult, RelayRendered, RelayImageContent } from './surface.js';
export { deliverPackage, verifyDeliveredPackage } from './package.js';
export type { DeliverPackageOptions, DeliveryResult, DeliveredExtraction } from './package.js';
export { MachineService, MachineServiceError, AcquireIndeterminateError, RelayCapacityError, RelayCapabilityUnavailableError, capacityRefusal, parseCapacityRefusal, expectMachineService, SERVICE_NAME } from './machine-service.js';
export type { VmLease, MachineList, MachineOffer, HostResourcesSnapshot, HostIsolationState, HostTelemetrySnapshot, CapacityCandidate, CapacityBusyPayload, CapabilityUnavailablePayload, VmImages, MachineServiceOptions, VmBackend } from './machine-service.js';
export { CAPABILITY_NAMES, ISOLATION_MODES, EXCLUSIVE_MAX_CPU_BUSY_PCT, hasCapability, hasAllCapabilities, telemetryUnhealthyReason } from './capability.js';
export type { CapabilityName, IsolationMode } from './capability.js';
export { probeLocal } from './probe.js';
export { relayStateRoot, evidenceRoot, guestNetwork, GUEST_NETWORKS, maxGuests, DEFAULT_MAX_GUESTS, onExit, ON_EXIT } from './config.js';
export type { GuestNetwork, OnExit } from './config.js';
export { loadEnvironment, selectedEnvironment, environmentVariables, matchesEnvironment, canonicalPath, LEGACY_PROFILE } from './environment.js';
export type { VmEnvironment, EnvironmentIdentity, SelectedEnvironment } from './environment.js';
export { consoleStatus, acquisitionCapabilities } from './console.js';
export type { ConsoleStatus, ConsoleAttemptStatus } from './console.js';
export { ImageStore, imageCapability, imageFailure } from './images.js';
export type { ImageTarget, ImageStatus, ImageDescriptor, ImageResult, ImageStoreOptions } from './images.js';
export { prepareImage, IMAGE_PRESENTATION_POLICY, PresentationUnavailableError } from './image-presentation.js';
export type { PreparedImage } from './image-presentation.js';
export { refreshEvidenceState } from './evidence-merge.js';
export { ImageTransferError } from './transfer.js';
export type { ImageTransferErrorCode, ImageTransferOptions } from './transfer.js';
