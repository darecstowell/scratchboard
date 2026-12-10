---
title: Scope live updates per board
status: ready-for-agent
---

# Scope live updates per board

Implement the live update isolation in [the spec](../docs/specs/live-repository-boards.md), reusing the existing watch and event-stream mechanisms.

Blocked by: 52

## Done when

- Each board receives only its own rescanned payload and warnings after an edit.
- Two public event streams demonstrate isolation with overlapping ticket IDs.
