# Project Name Resolution and Overrides Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve names only from ID-linked DOM evidence, persist unnamed project IDs, and support manual display-name overrides across the panel, Bridge filter, and Options.

**Architecture:** Preserve the legacy automatic-name map. Add versioned project metadata containing known IDs and optional manual names, expose effective names and metadata through the existing repository, and reuse the existing project settings and saved-data manager.

**Tech Stack:** TypeScript, React, Chrome `storage.local`, Node test runner, pnpm.

**Spec:** `docs/superpowers/specs/2026-11-29-project-name-resolution-and-overrides-design.md`

## Global Constraints

- Keep project IDs canonical and folder-pattern values unchanged.
- Preserve legacy `chatPanelPlus.projectNames` data and settings JSON compatibility.
- Prefer manual names over live and cached automatic names; clearing restores auto or `名称未記録`.
- No title-based or proximity-only project association.
- Do not change Bridge ID filtering or conversation-specific state.
- Keep each handwritten code, configuration, CSS, and test file at or below 500 physical lines and 32 KiB.
- Use the existing checkout, one normal branch, no subagents, and no added worktree.

## Review Focus

- A different sidebar project has the same name as a candidate: the candidate must not be attributed by text alone.
- A blank main project link has no readable name: the project ID still becomes known and the title says `名称未記録`.
- A folder row is only accepted when its structural group contains an ID-bearing link for that same project.
- Existing automatic names and folder patterns remain after manual save, change, or clear.
- Storage changes from Options refresh the open panel and Bridge labels without a page reload.

---

### Task 1: Project name metadata repository

**Files:** `src/shared/project-names-repository.ts`, `tests/project-names-repository.test.ts`, and a focused metadata fixture/test if needed.

- [x] Add failing tests for old-format compatibility, known-ID registration without a name, manual save/replace/clear, conflict handling, auto-name preservation, and manual-over-auto precedence.
- [x] Run the focused tests and confirm the expected failures.
- [x] Implement additive versioned metadata and effective-name reads while keeping the old name-map shape intact.
- [x] Run repository tests and verify manual clear reveals auto name or leaves the name unresolved.

### Task 2: DOM resolution and panel title

**Files:** `src/content/project-context.ts`, `src/content/project-title-controller.ts`, `src/content/ProjectPanelTitle.tsx`, `tests/project-context.test.ts`, `tests/project-title-controller.test.ts`, `tests/project-dom-fixture.ts`.

- [x] Add failing fixtures for the observed blank main link, the diagnostic-proven same-ID folder-row relationship, and the unrelated same-name false corroboration case.
- [x] Run those tests and confirm they fail for the current name-only corroboration/default-title behavior.
- [x] Resolve the row-to-ID relation from the returned DOM evidence; leave names unresolved if that relation cannot be shown. The implementation requires the folder row's nearest `role=listitem` to contain a matching project conversation link, checks normalized project and current conversation IDs, and rejects multiple folder rows, mixed IDs, and multiple list-item candidates.
- [x] Persist canonical URL IDs and implement effective-name precedence plus the `名称未記録` project title.
- [x] Add a storage-change refresh path for manual overrides; verify no stale async read can replace a newer manual name.
- [x] Run context and title-controller tests.

### Task 3: Existing Options and Bridge labels

**Files:** `options/src/ProjectFolderPatternsSettings.tsx`, `src/content/CodexBridgeProjectFolderFilter.tsx`, repository/UI tests.

- [x] Add failing tests for unnamed IDs in the settings list and Bridge candidates, manual-name labels, and manual clear fallback.
- [x] Extend the existing project selector section with manual-name save and clear controls; retain folder-pattern drafts and values.
- [x] Load known IDs and effective names in the Bridge list and Options selector, with all stored values still keyed by project ID.
- [x] Subscribe to the new metadata key and run UI-focused tests.

### Task 4: Saved-data manager and compatibility

**Files:** `options/src/saved-data-manager.ts`, `options/src/OptionsDataManager.tsx`, `tests/options-saved-data-manager.test.ts`, `tests/options-saved-data-deletion.test.ts`.

- [x] Add failing tests for metadata visibility and per-ID metadata deletion while preserving automatic names and patterns.
- [x] Add the metadata key to the existing allowlist and display it in the existing saved-data manager.
- [x] Run saved-data tests and legacy name-migration tests.

### Task 5: Full verification and delivery

**Files:** all task files.

- [x] Run `pnpm test` (934 tests passed; the script ran the complete four-target build), `pnpm build`, `pnpm lint`, and `pnpm typecheck`; `pnpm lint` includes the source-size check.
- [x] Run `git diff --check` and inspect the complete diff and file-size limits.
- [x] Commit the implementation on `codex/project-name-resolution-20261129` (`368e27d`) and push it to `origin`.
- [x] Keep `main` unmerged until user acceptance; acceptance was received on 2026-11-29 and merge was authorized in the follow-up.

## User Chrome acceptance

Reported by the user on 2026-11-29 for implementation HEAD `c2b3d8cb32d0a74c9ca35a00fe0c76a75ec6eea3`. All seven checks passed in the user's regular Chrome profile:

1. Project name auto-detection appears in the panel heading.
2. The project appears in the Options project list.
3. The project appears in Bridge filter candidates.
4. A manual display-name change is reflected.
5. The manual name remains after F5.
6. Clearing the manual name restores the detected automatic name.
7. Work-folder settings continue to work for the project.

This is a user-reported live acceptance result; it was not independently repeated from this checkout. The separate final-answer auto-reflection issue was outside this change and remains unmodified.
