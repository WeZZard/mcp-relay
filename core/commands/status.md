---
name: status
skillName: relay-status
displayName: "Relay Status"
shortDescription: "Report active relay guests and VM leases"
defaultPrompt: "Check active relay guests and VM leases."
tool: relay_status
description: "Report this session's guests and their VM leases exactly as the relay_status tool sees them. Read-only."
skillDescription: "Report this session's guests and their VM leases exactly as the relay_status tool sees them. Activate when the user asks for VM relay status or active guest leases."
skillHeading: "VM Relay Status"
---
Call the `relay_status` tool once, with no arguments, and report its answer to the user exactly as it is. Do not act on any guest from here: `relay_finish` and `relay_release` are separate relay actions.
