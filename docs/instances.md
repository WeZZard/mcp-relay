# Every instance

This document is the design for DC-74 to DC-79 in [decisions.md](decisions.md#every-instance). It is the relay's half of machine-service's [FD-7](../../vm-service/docs/arch/federation.md#fd-7-catalog-questions-and-image-acquisition) and [CN-1](../../vm-service/docs/arch/consumers.md#cn-1-mcp-relay).

## 1. Context

- The search contract and the relay were designed when machine-service ran on one Mac and the relay ran on that same Mac, so the loopback instance was the whole lab.
- machine-service now runs on several Macs, and a Mac may run an instance that offers nothing (machine-service DC-93). Before this design, relay_search, relay_probe, relay_acquisition_capabilities, the image catalog checks of relay_stage and relay_probe, and every image acquisition asked only the loopback instance. A relay on a Mac that offers nothing therefore answered an empty catalog, `{"applications":[],"truncated":false}`, while the Macs that host the virtual machines listed the application, and it could not acquire a virtual machine at all.
- Only the owner of a durable machine was found across instances (DC-29, DC-35).

## 2. Finding the instances (DC-74)

- The relay finds instances as machctl does, and as it already finds a durable machine's owner ([durable-machines.md §2](durable-machines.md#2-choosing-a-machine-dc-29-dc-35-dc-37)): the loopback instance at `MCP_RELAY_URL`, then every instance that Bonjour or Consul lists, in the mode `MACHINE_SERVICE_DISCOVERY` chooses, each confirmed by its `/health` and its `machine_id`. The same instance found twice, such as the loopback instance and its own advertisement, counts once by `machine_id` and port.
- The relay talks to an origin off loopback only when discovery found it. The agent can name an instance, but never an address that discovery did not find.
- The loopback instance is the configured one and is always asked. Its `/health` only names it, so only a request that reaches nothing at all makes it unreachable.
- Each instance is named by the name its `/health` answers. A former name and a `machine_id` name it too.
- An instance that does not answer stays in every answer as unreachable, with its error. A discovery that fails, or that a test process may not run (DC-67), is reported beside the loopback instance as `discovery`, and the loopback instance still answers.
- A selected environment pins its own instance, so under one the relay asks only that instance and runs no discovery (machine-service DC-64).

## 3. Questions (DC-75, DC-76)

- relay_search, relay_probe with `scope: "host"`, and relay_acquisition_capabilities take an optional `instance`, which narrows the question to one instance. When no instance has that name, Bonjour looks once more after 2 seconds (machine-service MI-5), and the call is then refused with the instances there are.
- **relay_search** asks each instance for `/applications`, and for `/images` to learn the catalog's generation and status. It matches each catalog on its own, by the rules of the [search contract](search-contract.md#matching). An installation that several instances offer with the same facts is listed once, with an `instances` list that names each instance, its `machine_id` and its catalog `generation`. An installation whose facts differ between instances, such as a version that one Mac has not yet synced, is listed once for each set of facts. The result's top-level `instances` lists every instance asked, with whether it answered, its catalog's generation and status, or its error. The response budget counts the whole result, these lists included. The search is an error only when no instance answered with a valid catalog, so an empty result still means that no catalog lists the application.
- **relay_probe** with `scope: "host"` reports, under `relay.instances`, each instance's name, `machine_id`, origin, `role`, images, `capacity`, `machines`, `offers`, `resources`, `isolationState`, and `telemetry` (DC-76, DC-98). `relay.reachable` is true when any instance answered, and an instance whose `/images` catalog is unavailable still reports its `/machines` snapshot when `GET /machines` answers.
- **relay_acquisition_capabilities** reports each instance's capabilities, or its diagnostic, under `instances`. It is an error only when no instance answered.
- A guest's own questions, relay_probe with `scope: "guest"` and the capture check of relay_stage, ask the instance that owns the guest's lease.

## 4. Image and capability acquisition (DC-77, DC-97, DC-98, DC-99)

- `relay_acquire` takes exactly one of `image`, `machine`, or `require` (a list of required capabilities such as `xcode`, `simctl`, `metal3`, `unreal`, `durable`, `virtual`, `cua-driver`, `claude-code`, `codex`, `unity`, or `ci-idle`), plus optional `isolation` (`"shared"` by default or `"exclusive"`).
- Worker instances (`role: "worker"`) rank ahead of `control` instances (`role: "control"`). Unpinned `exclusive` acquisitions exclude `control` instances; explicit `instance` or `machine` pinning passes `allow_control: true` so an explicit target on a control host is honored.
- For `require`, scarcity-aware scoring ranks eligible `durable`-only worker Macs (zero built VM offers, idle CI) ahead of VM-capable workers, then eligible virtual machine offers, preserving scarce virtual-machine slots for `image` requests.
- For `image` without `instance`, eligible offers with `base_available` and healthy telemetry rank `worker` instances ahead of `control` instances and lower `cpu_busy_pct` first, keeping deterministic discovery order on ties.
- The relay asks eligible candidates in ranked order, records each choice as an `acquire-choice` event, and fails over to the next candidate on any structured HTTP 409 capacity, isolation, role, resource-budget, or telemetry refusal.
- When capable targets exist but every eligible candidate is busy or returns a capacity refusal, `relay_acquire` withdraws the ungranted guest record immediately and fails fast with structured JSON `CAPACITY_BUSY` (`retryable: true`, `retryAfterSeconds`, and per-candidate diagnostics) so the caller agent enters a non-blocking wait state instead of blocking inside the tool call (DC-97, DC-99).
- When no discovered reachable instance offers the requested `image`, `machine`, or `require` capabilities, `relay_acquire` fails fast before reserving anything with structured JSON `CAPABILITY_UNAVAILABLE` (`retryable: false`).
- `instance` pins `image` or `require` to one instance, and `instance` with `machine` is refused because a durable machine names its own instance. `vnc: true` applies only to `image` acquisitions.

## 5. A lease on another instance (DC-78)

- The guest's record keeps the owning instance's origin, name and `machine_id`, as it does for a durable machine. Every later call on the guest goes to that instance: heartbeat, exec, transfers, the catalog check of relay_stage, release, and the check that the VM is gone, which reads the owner's `/machines`, because this host's Tart store does not hold the VM.
- A restored guest finds its owner again by `machine_id` and port, across a rename or a change of address (machine-service MI-5, MI-6). A guest saved without a `machine_id` requires its original name and origin.
- Files to and from a VM on another instance go as bytes, as they do for a durable machine (machine-service FD-4, DC-31), because a host path on this Mac means nothing to an instance on another Mac.
- A lease on the loopback instance keeps its binding of the loopback origin and this host's Tart store, unchanged.

## 6. The relay link (DC-78)

- Each lease's broker session goes to the `relay_url` that the lease's own instance advertises, with the grant its acquisition returned ([relay-agent-link.md §3](relay-agent-link.md#3-the-session-with-the-broker)). The relay keeps the grant with the backend of that instance, so two leases on two instances each use their own broker.

## 7. How this is proved (DC-79)

- `tests/federation.test.ts` runs a client Mac whose instance offers nothing, two instances that host VMs with different catalog generations, and a stopped one, through the injected Bonjour seam. It checks relay_search's instances and generations, `instance` narrowing, relay_probe and relay_acquisition_capabilities per instance, an acquisition that goes to a host and says why, a capacity refusal passing to the next instance, a pinned instance, a restart that finds the owner again after a rename, and that local-only discovery never browses.
- `tests/fleet-allocation.test.ts` proves `require` and `isolation` schema validation, full `relay_probe` fleet visibility, worker-first and scarcity-aware placement across mixed `control` and `worker` instances, mixed durable/virtual HTTP 409 failover, and fail-fast `CAPACITY_BUSY` versus `CAPABILITY_UNAVAILABLE` contracts (DC-97 to DC-99).
- `scripts/live-federation.ts` is the opt-in live regression. It browses the network at run time and names no instance, reads each instance's own catalog, and checks that the built relay's relay_search and relay_acquisition_capabilities name every instance that lists the application, while the relay's loopback instance offers nothing. It is read-only. It failed on the relay before this design, which answered an empty search.
