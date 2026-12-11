# VibeCraft Coding Craftsmanship & Turn Lens Protocol

1. **Balanced Code Craft (Always On)**:
   - **No crude copy-paste**: When adding or editing logic that duplicates existing behavior (>=2 occurrences of the same rule or >=5 parallel lines), extract a small, cohesive helper function or flat lookup table near its callers, or reuse an existing helper in the codebase.
   - **No premature frameworks**: Never introduce single-implementation interfaces/abstract base classes, `Factory`/`Strategy`/`Registry`/`Manager` layers, pass-through wrappers, or speculative unused options for straightforward tasks. Prefer plain functions and flat data structures.
   - **No accidental over-coupling**: Do not merge two superficially similar branches that represent unrelated domain rules into one flag-riddled function.

2. **Turn Lens Right-Sidebar Reviews**:
   - When a `[VibeCraft:REVIEW_TURN]` instruction (from the `Stop` hook or the Turn Lens right-sidebar button) asks to review and explain a turn's changes, invoke the `vibecraft-reviewer` subagent (prefer `Model: "flash"`) with the indicated `conversationId`, `turnKey`, and `pluginRoot`, or write the structured review JSON directly using `node "<pluginRoot>/scripts/vibecraft-cli.mjs" save-review --conversation-id "<conversationId>" --turn-key "<turnKey>" --source "agent" --stdin`.
   - Do not repeat the full review JSON in chat; give a concise 1–2 line confirmation and (if the user hasn't opened it yet) offer the sidecar pill `[VibeCraft 改动解释](sidecar://vibecraft/turn-lens/)`.
