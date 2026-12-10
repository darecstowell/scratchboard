---
title: Switch between configured repository boards
status: ready-for-agent
---

# Switch between configured repository boards

Implement the live-mode repository list, exact checkout root validation, board URLs and ordered switcher in [the spec](52-switch-between-live-repository-boards.md). Preserve single-repository commands and each board's configuration and views.

Blocked by: none

## Done when

- A live server reads an ordered JSON list of absolute or list-relative checkout paths and serves each board at its own URL.
- The first board opens by default; board titles and paths identify switcher choices, and browser navigation preserves board hashes.
- Unreadable or invalid lists fail clearly, and single-repository behavior and exports remain unchanged.
- Public CLI and HTTP integration tests cover configured and autodetected checkouts with overlapping IDs.
