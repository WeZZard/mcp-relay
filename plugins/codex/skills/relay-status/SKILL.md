---
# Generated from core/commands/status.md — edit core/ instead.
name: relay-status
description: "Report this session's guests and their VM leases exactly as the relay_status tool sees them. Activate when the user asks for VM relay status or active guest leases."
---

# VM Relay Status

Call the `relay_status` tool once, with no arguments, and report its answer to the user exactly as it is. Do not act on any guest from here: `relay_finish` and `relay_release` are separate relay actions.
