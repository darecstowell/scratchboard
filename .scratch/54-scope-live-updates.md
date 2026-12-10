---
title: Scope live updates per board
status: ready-for-agent
---

# Scope live updates per board

Implement the live update isolation in [the spec](52-switch-between-live-repository-boards.md), reusing the existing watch and event-stream mechanisms.

Blocked by: 53

## Done when

- Each board receives only its own rescanned payload and warnings after an edit.
- Two public event streams demonstrate isolation with overlapping ticket IDs.
