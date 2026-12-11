# VibeCraft Coding Craftsmanship & Turn Lens Protocol

1. **Auto-Trigger Routing Rule（审核 / 检测代码必触发）**:
   - 只要用户提及 **「审核」「代码审核」「检测代码」「代码检测」「审查代码」「代码审查」「检查代码」「代码体检」** 或英文 **"audit code" / "review code" / "inspect code" / "check code"** 时，**必须先激活并遵循 `vibecraft` skill（`skills/vibecraft/SKILL.md`）**，从「复用与封装（防粗暴复制粘贴）」和「简洁与克制（防过度设计造框架）」双轴输出有文件与行号证据的审查结论；如涉及本轮改动，同步调用 `vibecraft-cli.mjs save-review` 更新右侧栏改动解释。

2. **Balanced Code Craft (Always On)**:
   - **No crude copy-paste**: When adding or editing logic that duplicates existing behavior (>=2 occurrences of the same rule or >=5 parallel lines), extract a small, cohesive helper function or flat lookup table near its callers, or reuse an existing helper in the codebase.
   - **No premature frameworks**: Never introduce single-implementation interfaces/abstract base classes, `Factory`/`Strategy`/`Registry`/`Manager` layers, pass-through wrappers, or speculative unused options for straightforward tasks. Prefer plain functions and flat data structures.
   - **No accidental over-coupling**: Do not merge two superficially similar branches that represent unrelated domain rules into one flag-riddled function.

3. **Turn Lens Right-Sidebar Reviews**:
   - When a `[VibeCraft:REVIEW_TURN]` instruction (from the `Stop` hook or the Turn Lens right-sidebar button) asks to review and explain a turn's changes, invoke the `vibecraft-reviewer` subagent (prefer `Model: "flash"`) with the indicated `conversationId`, `turnKey`, and `pluginRoot`, or write the structured review JSON directly using `node "<pluginRoot>/scripts/vibecraft-cli.mjs" save-review --conversation-id "<conversationId>" --turn-key "<turnKey>" --source "agent" --stdin`.
   - Do not repeat the full review JSON in chat; give a concise 1–2 line confirmation and (if the user hasn't opened it yet) offer the sidecar pill `[改动解释](sidecar://vibecraft/turn-lens/)`.
