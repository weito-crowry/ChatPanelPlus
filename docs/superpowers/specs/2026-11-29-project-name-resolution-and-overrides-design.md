# Project Name Resolution and Overrides

## Intent

Resolve ChatGPT project names from ID-linked sidebar evidence, preserve project IDs even when a display name is unavailable, and let users set an explicit display-name override. This addresses the observed Memnexia case where the URL ID is recognized but the blank main-page project link and absent sidebar project link leave the title at the `ChatPanelPlus` default.

## Goals

- Use canonical project IDs as identity and never infer identity from a project name, URL slug, first candidate, or proximity alone.
- Resolve a sidebar project name from a visible project folder row only when its nearest `role=listitem` contains a visible project conversation link whose normalized project ID matches the current project ID. When the URL includes a conversation ID, that link must match it too. Require exactly one folder row and one unambiguous list item; reject mixed project IDs and duplicate candidates. Do not use ancestor depth, layout classes, URL slugs, text equality, or proximity as identity evidence.
- Persist a canonical project ID when it is read from a supported project URL even if the name remains unknown.
- Show `名称未記録` in the panel title for a recognized project with no effective name; keep `ChatPanelPlus` for routes with no project ID.
- Support user-managed manual names that override automatic names consistently in the panel, Bridge candidate list, and Options project list.
- Clearing a manual name restores a cached automatic name or `名称未記録`.
- Keep folder patterns, IDs, existing automatic-name storage, conversation state, and settings JSON compatibility intact.

## Non-goals

- Change project-ID parsing, Bridge filtering by ID, folder-pattern matching, or conversation-scoped state.
- Automate Chrome acceptance or create a browser profile.
- Add a second project-name editor elsewhere in Options.

## Approaches

1. **Reuse the existing project settings section and add a versioned metadata key.** Keep `chatPanelPlus.projectNames` as the existing automatic-name cache. Store known IDs and optional manual names in a separate versioned metadata key, combine them through `ProjectNamesRepository`, and add the editor to the existing project folder settings section. This preserves legacy name-map values and keeps project-name behavior in one repository. **Chosen.**
2. **Change the existing project-name cache values to include source and registration state.** This requires migrating the current `Record<ID, string>` format and complicates old data-manager assumptions. Rejected in favor of an additive key.
3. **Add a separate project-name settings page.** This duplicates the existing project selector and folder settings workflow. Rejected.

## Behavior and data

- Existing `chatPanelPlus.projectNames` remains the automatic name map. Existing slug-key normalization and migration remain supported.
- A new versioned local metadata key records each known project ID. An entry may carry a normalized `manualName`; an entry without it is a known but unnamed project.
- Effective-name precedence is manual override, then the current ID-matched DOM name, then the cached automatic name, then `名称未記録`.
- Automatic DOM discovery may update only the automatic-name map. It must not erase or replace a manual override.
- Manual save and clear operations target the project ID only. They do not edit IDs or folder patterns.
- The current Options project section lists the union of known IDs, automatic-name IDs, and folder-pattern IDs. Its existing ID-valued selector remains the source of identity.
- The saved-data manager recognizes the new metadata key and can inspect/remove its per-project metadata without modifying automatic names or folder patterns.
- The read-only DOM diagnostic confirmed that the selected conversation is contained by the folder row's nearest `role=listitem`, while other project conversations are outside it. The resolver uses that semantic boundary and normalized conversation-link IDs. If it cannot identify one matching folder row under one list item, the name remains unknown rather than accepting a global same-text match.

## Verification

Add repository tests for old-format compatibility, ID registration, manual save/clear, and automatic re-detection under a manual override. Add DOM/controller tests for the observed blank main link, ID-linked folder-row name resolution, unrelated same-name rows, persistence, unresolved panel labeling, and settings/Bridge effective labels. Run the complete test suite, lint, typecheck, build, and source-size check. Chrome reload and live DOM acceptance remain user-run.
