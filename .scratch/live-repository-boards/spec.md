---
title: Switch between live repository boards
status: ready-for-agent
---

# Switch between live repository boards

## Problem Statement

I keep a local Markdown issue tracker in each of several Git checkouts. Scratchboard already shows each tracker's Kanban board, Wayfinder efforts, feature specs, and Markdown documents, with updates as files change. To move between repositories today, I have to launch and manage separate live sessions. I want a single local browser entry point that lets me choose which repository's board to use while keeping each tracker independent.

## Solution

Allow a live Scratchboard server to read an optional JSON file listing checkout roots in display order. Open the first available board and provide a top-level switcher to the other boards. Each board keeps its configuration or autodetection, views, and live updates. Ordinary single-repository launches and exports work as before.

## User Stories

1. As a developer working across repositories, I want one local address for my boards, so that I can move between trackers in the same browser.
2. As a developer, I want the repository list to come from a JSON file I maintain, so that I can decide exactly which checkouts appear.
3. As a developer, I want the switcher to follow the order in the JSON file, so that I can put frequently used boards first.
4. As a developer, I want the first available board to open at launch, so that I can start work immediately.
5. As a developer, I want to list checkouts by absolute path or by a path relative to the list file, so that I can use the same list from different working directories.
6. As a developer, I want an entry to name an exact Git checkout root, so that a nested checkout cannot accidentally open a parent repository's board.
7. As a maintainer, I want each checkout to keep its own board config, so that its lanes, filters, and ticket paths continue to fit its tracker.
8. As a maintainer, I want autodetection to work for checkouts without a board config, so that I can add them by path alone.
9. As a developer, I want to recognize each board by its existing title and distinguish boards with the same title, so that I can select the right checkout.
10. As a developer, I want Back and Forward to navigate between boards, so that I can return to a board with its search, sort, and filters.
11. As a developer, I want to see only the selected checkout's tickets and Kanban lanes, so that repositories can reuse the same ticket numbers independently.
12. As a Wayfinder user, I want each checkout's efforts and decision tickets to keep their existing views, so that I can follow progress in each tracker.
13. As a developer following a feature, I want its lead document and associated implementation tickets to stay together, so that I can read the spec while tracking delivery.
14. As a developer, I want Markdown detail views and links to work within the selected board, so that I can read the documents in context.
15. As a developer watching two boards in separate tabs, I want an edit to update only the affected board, so that I can trust what each tab shows.
16. As a developer, I want an unavailable checkout to show a short reason while healthy boards stay usable, so that I can keep working and fix the entry later.
17. As a developer, I want a clear launch error when the repository list cannot be read or parsed, so that I know which configuration to fix.
18. As an existing Scratchboard user, I want to keep launching a board with the config I already have, so that I can continue using my current commands.
19. As an existing Scratchboard user, I want a standalone HTML export or JSON scan to cover one repository, so that the artifact still describes the repository I chose.

## Implementation Decisions

- Multi-repository operation is opt-in and available in live mode. The repository list is separate from the existing per-checkout board config. Its entries are checkout paths, and its order determines switcher order. Read the file at launch. Resolve relative entries from the directory containing the list.
- Validate each entry as an exact local Git checkout root. Load its board config from that root when present, then reuse the existing detection and scan behavior for missing configuration. The ordinary single-repository root resolution rules continue to apply to ordinary single-repository commands.
- Use the resolved board title for navigation, with the existing directory-name fallback. Show enough path context to distinguish matching titles.
- Serve each board at its own URL on one loopback server and keep the existing host validation. Use ordinary browser navigation and preserve the board's existing URL hash behavior. Keep the existing browser launch controls.
- Reuse the board payload, bake, renderer, dialect, and filesystem watch mechanisms. Scope scans, warnings, current payloads, and server-sent events to a single checkout. Existing ticket IDs, dependencies, and links keep their repository-local meaning.
- Treat unreadable or malformed list files as startup errors. A listed checkout that fails to load remains in navigation with a reason while the working boards stay available. Restarting is sufficient to apply list changes or retry entries that failed at startup.
- Keep the server read-only and preserve the current standalone HTML and single-repository JSON contracts. The repository list configures the live server and stays out of portable board artifacts. Keep the zero-dependency install and Node 18 support.

## Testing Decisions

- Use live HTTP requests and event streams as the primary integration seam. Launch against two temporary Git checkouts with overlapping ticket IDs and distinguishable titles, ticket text, and groups. Use one configured checkout and one autodetected checkout. Fetch both board URLs and assert that each page contains its own data. Subscribe to both streams, edit a ticket in one checkout, observe its new payload, and verify isolation across the two public streams. Reuse the existing serve tests' fixture, HTTP, and event-stream patterns.
- At launch and through the served switcher, cover list order, first available board, absolute and list-relative paths, title fallback and duplicate-title disambiguation, an unavailable entry beside healthy boards, an invalid repository list, and a nested checkout with a config in a parent directory. Exercise these inputs at the public entry point.
- In a browser, open both boards in separate tabs and confirm the visible live update. Use Back and Forward after applying a filter and check that the board and its view restore. Open a Wayfinder effort, a feature and its implementation tickets, and a Markdown detail in the multi-repository UI. Existing dialect and renderer tests cover their detailed behavior.
- Keep the existing single-repository CLI, root resolution, serving, scan, and bake tests passing. Explicitly exercise a checkout with only its existing board config. Verify the supported Node 18 floor and the current Node release.

## Out of Scope

- A portfolio overview, merged Kanban board, or cross-repository dependency visualization.
- Repository discovery, browser-based additions or removals, list hot reload, and remembering the last selected repository across launches.
- Custom repository labels, a new ticket identity model, or a new dependency engine.
- Tracker write-back, changes to Markdown tracker conventions or upstream skills, and any Compass integration or dependency.
- Multi-repository HTML exports and multi-repository JSON scan output.

## Further Notes

The existing monorepo ticket covers selecting separate configs within one repository. This spec covers independent checkouts under one live server. The first release can use local fixture checkouts without access to any real project repositories.

## Done when

- One local live server opens the first available board and switches between configured checkouts in the agreed order. Browser history and each board's existing views work.
- Two boards with overlapping ticket IDs remain independent, including when a filesystem edit arrives while both boards are open.
- An unavailable checkout is visible with its reason and leaves healthy boards usable. An unreadable or malformed list produces a clear launch error.
- Existing single-repository serving, scanning, and standalone exports still work with the existing board config alone.
