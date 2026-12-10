---
title: Keep healthy boards available on checkout failure
status: ready-for-agent
---

# Keep healthy boards available on checkout failure

Implement unavailable checkout handling in [the spec](52-switch-between-live-repository-boards.md).

Blocked by: 53

## Done when

- Failed entries remain in the ordered switcher with a short reason while healthy boards are usable.
- The first available board opens, including when earlier entries fail; restarting retries failed entries.
- Public entry point tests cover missing and nested checkout cases.
