#!/usr/bin/env node
import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { finalizeHookTurn, loadConversationTimeline, recordHookEdit } from '../lib/review-store.mjs';
import { evaluateInlineCardInjection, syncTurnReviewArtifact } from '../lib/review-presenter.mjs';

const eventName = process.argv[2] || 'PostToolUse';

function writeOutput(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj ?? {})}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

function handleEvent(name, payload) {
  if (!payload || typeof payload !== 'object') return {};

  if (name === 'PostToolUse') {
    if (payload.error) return {};
    recordHookEdit(payload);
    return {};
  }

  if (name === 'PostInvocation') {
    const settings = createSettingsStore().get();
    if (!settings.syncArtifactCard && !settings.inlineSummaryCard) return {};
    const timeline = loadConversationTimeline({
      conversationId: payload.conversationId,
      artifactDirectoryPath: payload.artifactDirectoryPath,
      workspaceRoot: payload.cwd || payload.workspacePaths?.[0] || '',
    });
    const latestEdited = [...(timeline.turns || [])].reverse().find((t) => Array.isArray(t.files) && t.files.length > 0);
    if (!latestEdited) return {};
    if (settings.syncArtifactCard) {
      syncTurnReviewArtifact({
        conversationId: payload.conversationId,
        artifactDirectoryPath: payload.artifactDirectoryPath,
        turn: latestEdited,
        allTurns: timeline.turns,
      });
    }
    const inline = evaluateInlineCardInjection({
      conversationId: payload.conversationId,
      artifactDirectoryPath: payload.artifactDirectoryPath,
      transcriptPath: payload.transcriptPath,
      timeline,
      settings,
    });
    if (!inline?.markdown) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: inline.markdown,
            },
          },
        },
      ],
    };
  }

  if (name === 'Stop') {
    const { turn, hasReview } = finalizeHookTurn(payload);
    if (!turn || !Array.isArray(turn.files) || turn.files.length === 0) {
      return {};
    }
    const settings = createSettingsStore().get();
    if (settings.syncArtifactCard) {
      const timeline = loadConversationTimeline({
        conversationId: payload.conversationId,
        artifactDirectoryPath: payload.artifactDirectoryPath,
        workspaceRoot: payload.cwd || payload.workspacePaths?.[0] || '',
      });
      const richTurn = timeline.turns.find((t) => t.turnKey === turn.turnKey) || turn;
      syncTurnReviewArtifact({
        conversationId: payload.conversationId,
        artifactDirectoryPath: payload.artifactDirectoryPath,
        turn: richTurn,
        allTurns: timeline.turns,
      });
    }
    if (hasReview || payload.continuationActive === true) {
      return {};
    }
    if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
      return {};
    }
    if (settings.reviewMode !== 'auto-agent') {
      return {};
    }

    const changedLines = (turn.totalAdded || 0) + (turn.totalRemoved || 0);
    if (changedLines < settings.minChangedLinesForAuto) {
      return {};
    }

    const convId = payload.conversationId || '';
    const fileList = turn.files.slice(0, 6).map((f) => f.relPath || f.path).join(', ');
    const reason = [
      `[VibeCraft:REVIEW_TURN] 本轮改动了 ${turn.files.length} 个文件（+${turn.totalAdded || 0}/-${turn.totalRemoved || 0}：${fileList}），尚未写入右侧栏改动解释。`,
      `请调用 \`vibecraft-reviewer\` 子 Agent（Model: "flash"）只读审查本轮改动，参数：conversationId="${convId}", turnKey="${turn.turnKey}", pluginRoot="${PLUGIN_ROOT}"。`,
      `审查结果请通过 \`node "${PLUGIN_ROOT}/scripts/vibecraft-cli.mjs" save-review --conversation-id "${convId}" --turn-key "${turn.turnKey}" --source agent --stdin\` 保存，完成后仅简短确认 1 句话即可。`,
    ].join(' ');

    return { decision: 'continue', reason };
  }

  return {};
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('error', () => { writeOutput({}); process.exit(0); });
process.stdin.on('end', () => {
  try {
    const trimmed = raw.trim();
    const payload = trimmed ? JSON.parse(trimmed) : {};
    writeOutput(handleEvent(eventName, payload));
  } catch (err) {
    if (process.env.VIBECRAFT_DEBUG === '1') {
      process.stderr.write(`[vibecraft hook error] ${err?.stack || err}\n`);
    }
    writeOutput({});
  }
});
