import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fsPathToUri, readJsonSafe, resolveConversationStateDir, resolveTranscriptPaths, uriToFsPath, writeJsonAtomic } from './paths.mjs';
import { cleanUserText, extractToolEdits, parseTranscriptTurns } from './transcript-parser.mjs';
import { analyzeTurnCraft } from './craft-analyzer.mjs';
import { normalizeReviewPayload } from './ai-reviewer.mjs';

const analysisCache = new Map();
const lockBuffer = new Int32Array(new SharedArrayBuffer(4));
const hash = value => createHash('sha1').update(JSON.stringify(value)).digest('hex');
const filesOf = turn => Array.isArray(turn?.files) ? turn.files : [];

function context(payload) {
  const cwd = payload.workspaceRoot || payload.cwd || '';
  const workspaceRoot = typeof cwd === 'string' && cwd.startsWith('file:') ? uriToFsPath(cwd) : cwd;
  return {
    conversationId: payload.conversationId ?? payload.conversation_id,
    artifactDirectoryPath: payload.artifactDirectoryPath ?? payload.artifact_directory_path,
    env: payload.env,
    workspaceRoot: workspaceRoot || '',
  };
}

function statePaths(options) {
  const dir = resolveConversationStateDir(options.conversationId, options);
  if (!dir) return null;
  return { dir, turns: join(dir, 'turns.json'), reviews: join(dir, 'reviews.json') };
}

function withStateLock(paths, update) {
  mkdirSync(paths.dir, { recursive: true });
  const lock = join(paths.dir, '.review-store.lock');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 15000) {
          rmdirSync(lock);
          continue;
        }
      } catch { /* Lock released concurrently. */ }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(lockBuffer, 0, 0, 20);
    }
  }
  try { return update(); } finally { try { rmdirSync(lock); } catch {} }
}

function storedTurns(paths) {
  const turns = readJsonSafe(paths.turns)?.turns;
  return Array.isArray(turns) ? turns : [];
}

function storedReviews(paths) {
  const reviews = readJsonSafe(paths.reviews)?.reviews;
  return reviews && typeof reviews === 'object' && !Array.isArray(reviews) ? reviews : {};
}

function transcript(options) {
  const paths = resolveTranscriptPaths(options.conversationId, options);
  if (!paths) return [];
  return parseTranscriptTurns(paths.compactPath ?? paths.transcriptPath ?? paths.compact, {
    fullPath: paths.fullPath ?? paths.fullTranscriptPath ?? paths.transcriptFullPath ?? paths.full,
    workspaceRoot: options.workspaceRoot,
  }).turns;
}

function totals(turn) {
  turn.totalAdded = turn.files.reduce((sum, file) => sum + (file.addedLines || 0), 0);
  turn.totalRemoved = turn.files.reduce((sum, file) => sum + (file.removedLines || 0), 0);
  return turn;
}

function fileKey(file) {
  return file.path || (file.uri && uriToFsPath(file.uri)) || file.relPath;
}

function richer(a, b) {
  const weight = file => (file.editCount || 0) * 10000 + (file.diffPreview?.length || 0) + (file.snippets?.length || 0) * 100;
  const [primary, secondary] = weight(a) >= weight(b) ? [a, b] : [b, a];
  return {
    ...secondary, ...primary,
    action: a.action === 'create' || b.action === 'create' ? 'create' : 'edit',
    diffPreview: primary.diffPreview || secondary.diffPreview || '',
    snippets: primary.snippets?.length ? primary.snippets : secondary.snippets || [],
  };
}

function mergeTurns(transcriptTurns, hookTurns) {
  const matched = new Set();
  const result = hookTurns.map(hook => {
    const transcriptTurn = transcriptTurns.find(turn => !matched.has(turn) && turn.turnKey === hook.turnKey && turn.userPrompt === hook.userPrompt)
      || [...transcriptTurns].reverse().find(turn => !matched.has(turn) && turn.userPrompt === hook.userPrompt);
    if (!transcriptTurn) return hook;
    matched.add(transcriptTurn);
    const files = new Map(filesOf(transcriptTurn).map(file => [fileKey(file), file]));
    for (const file of filesOf(hook)) {
      const key = fileKey(file);
      files.set(key, files.has(key) ? richer(files.get(key), file) : file);
    }
    return totals({
      ...hook, ...transcriptTurn, turnKey: hook.turnKey, turnIndex: hook.turnIndex,
      files: [...files.values()], assistantSummary: transcriptTurn.assistantSummary || hook.assistantSummary || '',
      createdAt: transcriptTurn.createdAt ?? hook.createdAt, updatedAt: transcriptTurn.updatedAt ?? hook.updatedAt,
      editStepCount: Math.max(hook.editStepCount || 0, transcriptTurn.editStepCount || 0),
    });
  });
  const used = new Set(result.map(turn => turn.turnKey));
  let next = Math.max(0, ...[...transcriptTurns, ...hookTurns].map(turn => turn.turnIndex || 0)) + 1;
  for (const turn of transcriptTurns) {
    if (matched.has(turn)) continue;
    const turnKey = used.has(turn.turnKey) ? `turn-${next++}` : turn.turnKey;
    used.add(turnKey);
    result.push(turnKey === turn.turnKey ? turn : { ...turn, turnKey, turnIndex: Number(turnKey.slice(5)) });
  }
  return result.sort((a, b) => a.turnIndex - b.turnIndex);
}

function rememberTurn(turns, turn) {
  const index = turns.findIndex(item => item.turnKey === turn.turnKey);
  if (index < 0) turns.push(turn);
  else turns[index] = turn;
}

function newTurn(turns, userPrompt, now) {
  const turnIndex = Math.max(0, ...turns.map(turn => turn.turnIndex || 0)) + 1;
  return { turnKey: `turn-${turnIndex}`, turnIndex, stepStart: null, stepEnd: null, createdAt: now, updatedAt: now, userPrompt, assistantSummary: '', files: [], totalAdded: 0, totalRemoved: 0, editStepCount: 0 };
}

function analysisFor(turn, workspaceRoot) {
  const files = filesOf(turn);
  const digest = createHash('sha1').update(JSON.stringify([workspaceRoot, files]));
  try {
    const root = workspaceRoot && realpathSync(workspaceRoot);
    if (root) {
      for (const file of files) {
        try {
          const path = realpathSync(resolve(root, file.path || file.relPath));
          const rel = relative(root, path);
          if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
          const stat = statSync(path);
          if (stat.isFile() && stat.size <= 256 * 1024) digest.update(readFileSync(path));
        } catch { /* The turn still carries its recorded edits. */ }
      }
      try { digest.update(readFileSync(join(root, '.git', 'index'))); } catch { /* No local git index. */ }
    }
  } catch { /* The workspace may have moved. */ }
  const key = digest.digest('hex');
  if (analysisCache.has(key)) return analysisCache.get(key);
  const result = analyzeTurnCraft({ files, workspaceRoot });
  if (analysisCache.size >= 128) analysisCache.delete(analysisCache.keys().next().value);
  analysisCache.set(key, result);
  return result;
}

export function recordHookEdit(payload) {
  const options = context(payload);
  const toolCall = payload.toolCall ?? payload.tool_call ?? { name: payload.toolName ?? payload.tool_name, args: payload.toolInput ?? payload.tool_input };
  const edits = extractToolEdits(toolCall, options.workspaceRoot);
  if (!edits.length) return null;
  const userPrompt = cleanUserText(payload.lastUserInput ?? payload.last_user_input);
  const paths = statePaths(options);
  if (!paths) return null;
  return withStateLock(paths, () => {
    const turns = storedTurns(paths);
    const transcriptTurns = transcript(options);
    const latest = mergeTurns(transcriptTurns, turns).at(-1);
    const latestHook = latest && turns.find(turn => turn.turnKey === latest.turnKey);
    const now = new Date().toISOString();
    const current = latest && !latest.finalizedAt && (!userPrompt || latest.userPrompt === userPrompt) ? latestHook || { ...latest, files: [], editStepCount: 0 } : newTurn([...turns, ...transcriptTurns], userPrompt, now);
    const files = new Map(filesOf(current).map(file => [fileKey(file), file]));
    for (const edit of edits) {
      const previous = files.get(edit.path);
      files.set(edit.path, {
        path: edit.path, relPath: edit.relPath, uri: fsPathToUri(edit.path),
        action: previous?.action === 'create' ? 'create' : edit.action,
        editCount: (previous?.editCount || 0) + 1,
        addedLines: (previous?.addedLines || 0) + edit.addedLines,
        removedLines: (previous?.removedLines || 0) + edit.removedLines,
        diffPreview: [previous?.diffPreview, edit.diffPreview].filter(Boolean).join('\n').slice(0, 12000),
        snippets: [...(previous?.snippets || []), { targetSnippet: edit.targetSnippet, replacementSnippet: edit.replacementSnippet }],
      });
    }
    const turn = totals({ ...current, updatedAt: now, files: [...files.values()], editStepCount: (current.editStepCount || 0) + 1 });
    rememberTurn(turns, turn);
    writeJsonAtomic(paths.turns, { version: 1, turns });
    return turn;
  });
}

export function finalizeHookTurn(payload) {
  const options = context(payload);
  const paths = statePaths(options);
  if (!paths) return { turn: null, hasReview: false };
  return withStateLock(paths, () => {
    const turns = storedTurns(paths);
    const timeline = mergeTurns(transcript(options), turns);
    const userPrompt = cleanUserText(payload.lastUserInput ?? payload.last_user_input);
    const current = payload.turnKey ? timeline.find(turn => turn.turnKey === payload.turnKey) : [...timeline].reverse().find(turn => !userPrompt || turn.userPrompt === userPrompt);
    if (!current) return { turn: null, hasReview: false };
    const finalizedAt = current.finalizedAt || new Date().toISOString();
    const turn = { ...current, finalizedAt, staticAnalysis: analysisFor(current, options.workspaceRoot) };
    rememberTurn(turns, turn);
    writeJsonAtomic(paths.turns, { version: 1, turns });
    return { turn, hasReview: Object.hasOwn(storedReviews(paths), turn.turnKey) };
  });
}

export function saveTurnReview({ turnKey, review, source = 'agent', ...payload }) {
  if (typeof turnKey !== 'string' || !turnKey) throw new TypeError('缺少轮次标识。');
  const options = context(payload);
  const paths = statePaths(options);
  if (!paths) throw Object.assign(new Error('无效的 conversationId 或 artifactDirectoryPath。'), { status: 400 });
  return withStateLock(paths, () => {
    const turn = mergeTurns(transcript(options), storedTurns(paths)).find(item => item.turnKey === turnKey);
    const saved = { ...normalizeReviewPayload(review, { ...turn, turnKey }), source, updatedAt: new Date().toISOString() };
    const reviews = { ...storedReviews(paths), [turnKey]: saved };
    writeJsonAtomic(paths.reviews, { version: 1, reviews });
    return saved;
  });
}

export function loadConversationTimeline(payload) {
  const options = context(payload);
  const { conversationId, workspaceRoot } = options;
  const paths = statePaths(options);
  if (!paths) {
    return { conversationId: conversationId || '', workspaceRoot, turns: [], latestTurnKey: '', etag: 'empty' };
  }
  const reviews = storedReviews(paths);
  const turns = mergeTurns(transcript(options), storedTurns(paths)).map(turn => {
    const staticAnalysis = analysisFor(turn, workspaceRoot);
    const files = Array.isArray(staticAnalysis.enrichedFiles) && staticAnalysis.enrichedFiles.length
      ? staticAnalysis.enrichedFiles
      : turn.files;
    const review = Object.hasOwn(reviews, turn.turnKey) ? reviews[turn.turnKey] : null;
    return { ...turn, files, staticAnalysis, review, effectiveVerdict: review?.craftVerdict || staticAnalysis };
  });
  const latestTurnKey = turns.at(-1)?.turnKey ?? '';
  const etag = hash({ conversationId, workspaceRoot, turns, latestTurnKey });
  return { conversationId, workspaceRoot, turns, latestTurnKey, etag };
}
