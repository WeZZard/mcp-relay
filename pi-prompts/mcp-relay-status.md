---
# Generated from core/commands/status.md — edit core/ instead.
description: "Report this session's guests and their VM leases exactly as the relay_status tool sees them. Read-only."
---
Call the `relay_status` tool once, with no arguments, and report its answer to the user exactly as it is. Do not act on any guest from here: `relay_finish` and `relay_release` are separate relay actions.
