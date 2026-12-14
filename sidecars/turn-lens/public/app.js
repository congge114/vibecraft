(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const mcp = window.turnLensMcp;

  const els = {
    liveDot: $('live-indicator'),
    turnSelect: $('turn-select'),
    refreshBtn: $('refresh-btn'),
    settingsBtn: $('settings-btn'),
    emptyState: $('empty-state'),
    turnView: $('turn-view'),
    sourceBadge: $('review-source-badge'),
    turnStats: $('turn-stats'),
    headline: $('summary-headline'),
    summaryBody: $('summary-body'),
    promptStrip: $('user-prompt-strip'),
    verdictPill: $('verdict-pill'),
    cohesionScore: $('cohesion-score'),
    cohesionTrack: $('cohesion-track'),
    cohesionFill: $('cohesion-fill'),
    cohesionNote: $('cohesion-note'),
    restraintScore: $('restraint-score'),
    restraintTrack: $('restraint-track'),
    restraintFill: $('restraint-fill'),
    restraintNote: $('restraint-note'),
    reviewBtn: $('review-btn'),
    askAgentBtn: $('ask-agent-btn'),
    reviewStatus: $('review-status'),
    highlightsSection: $('highlights-section'),
    highlightsList: $('highlights-list'),
    findingsCount: $('findings-count'),
    findingsEmpty: $('findings-empty'),
    findingsList: $('findings-list'),
    filesCount: $('files-count'),
    filesList: $('files-list'),
    toast: $('toast'),
    settingsDialog: $('settings-dialog'),
    settingsForm: $('settings-form'),
    dialogCloseBtn: $('dialog-close-btn'),
    dialogCancelBtn: $('dialog-cancel-btn'),
    minLinesInput: $('min-lines-input'),
    syncArtifactCheck: $('sync-artifact-check'),
    inlineSummaryCheck: $('inline-summary-check'),
    aiProvider: $('ai-provider'),
    aiBaseUrl: $('ai-base-url'),
    aiModel: $('ai-model'),
    aiKey: $('ai-key'),
    aiKeyStatus: $('ai-key-status'),
    clearKeyCheck: $('clear-key-check'),
    settingsError: $('settings-error'),
  };

  const state = {
    conversationId: '',
    workspaceUri: '',
    pluginRoot: '',
    turns: [],
    selectedTurnKey: '',
    etag: '',
    settings: null,
    reviewBusy: false,
    pollSeq: 0,
    openDiffKeys: new Set(),
    closedDiffKeys: new Set(),
    latestEditedTurnKey: '',
    autoByokTriggered: new Set(),
    toastTimer: null,
    lastSyncAt: '',
  };

  const VERDICT_LABEL = {
    na: '无适用代码',
    incomplete: '未能完成体检',
    good: '结构健康',
    watch: '有可优化点',
    refactor: '建议重构',
  };

  const AXIS_LABEL = {
    duplication: '重复/封装',
    overengineering: '过度设计',
    readability: '可读性',
  };

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === undefined || child === null || child === false) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2600);
  }

  function setStatus(message, isError = false) {
    if (!message) {
      els.reviewStatus.hidden = true;
      els.reviewStatus.textContent = '';
      els.reviewStatus.classList.remove('error');
      return;
    }
    els.reviewStatus.textContent = message;
    els.reviewStatus.classList.toggle('error', isError);
    els.reviewStatus.hidden = false;
  }

  async function apiFetch(path, { method = 'GET', body } = {}) {
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
    const options = { method };
    if (body !== undefined) {
      options.body = JSON.stringify(body);
      options.headers = { 'Content-Type': 'application/json' };
    }
    const res = await fetcher(path, options);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload?.error || `请求失败 (${res.status})`);
    }
    return payload;
  }

  function getSelectedTurn() {
    if (!state.turns.length) return null;
    return state.turns.find((t) => t.turnKey === state.selectedTurnKey) || state.turns.at(-1);
  }

  function scoreClass(score) {
    if (score >= 75) return 'good';
    if (score >= 55) return 'watch';
    return 'refactor';
  }

  function renderMeter(scoreEl, trackEl, fillEl, noteEl, score, note) {
    trackEl.hidden = !Number.isFinite(score);
    if (trackEl.hidden) {
      scoreEl.textContent = '—';
      trackEl.removeAttribute('aria-valuenow');
      fillEl.style.width = '0%';
      noteEl.textContent = note || '';
      return;
    }
    const safeScore = Math.max(0, Math.min(100, Math.round(score)));
    const tone = scoreClass(safeScore);
    scoreEl.textContent = `${safeScore} / 100`;
    trackEl.setAttribute('aria-valuenow', String(safeScore));
    fillEl.style.width = `${safeScore}%`;
    fillEl.className = `meter-fill ${tone}`;
    noteEl.textContent = note || '';
  }

  function renderDiffLines(diffText) {
    const pre = el('pre', { className: 'diff-pre' });
    const lines = String(diffText || '').split('\n').slice(0, 140);
    if (!lines.length || (lines.length === 1 && !lines[0])) {
      pre.textContent = '（暂无行级 diff 预览）';
      return pre;
    }
    for (const line of lines) {
      let cls = 'diff-line';
      if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
      else if (line.startsWith('@@')) cls += ' hunk';
      pre.append(el('span', { className: cls, text: line || ' ' }));
    }
    return pre;
  }

  function buildAgentReviewPrompt(turn) {
    const fileList = (turn.files || []).map((f) => f.relPath || f.path).join(', ');
    return [
      `[VibeCraft:REVIEW_TURN] 请调用 \`vibecraft-reviewer\` 子 Agent（Model: "flash"）审查并白话解释本会话第 ${turn.turnIndex} 轮改动（turnKey="${turn.turnKey}"，涉及文件：${fileList || '本轮编辑'}）。`,
      `审查重点：1) 是否有重复堆积应封装重组；2) 是否有过度设计或多余框架抽象。`,
      `完成后执行 \`node "${state.pluginRoot}/scripts/vibecraft-cli.mjs" save-review --conversation-id "${state.conversationId}" --turn-key "${turn.turnKey}" --source agent --stdin\` 写入右侧栏，并在对话中仅做 1 句话简短确认。`,
    ].join('\n');
  }

  async function copyText(text) {
    const value = String(text ?? '');
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch { /* Fallback below. */ }
    }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;inset:-9999px;opacity:0';
      document.body.append(area);
      area.select();
      const ok = Boolean(document.execCommand?.('copy'));
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function sendToCurrentAgent(prompt, successToast) {
    if (!window.sidecar?.agent?.sendMessage || !state.conversationId) {
      const ok = await copyText(prompt);
      showToast(ok ? '已将重构指令复制到剪贴板' : '剪贴板写入受限，请手动复制该重构指令');
      return;
    }
    try {
      await window.sidecar.agent.sendMessage(prompt, state.conversationId);
      showToast(successToast);
    } catch (err) {
      setStatus(`发送到对话失败：${err.message}`, true);
    }
  }

  function computeEditSignature(turn) {
    const files = Array.isArray(turn?.files) ? turn.files : [];
    const parts = files
      .map((f) => `${f.relPath || f.path || ''}:${f.action || ''}:${f.editCount || 0}:${f.addedLines || 0}:${f.removedLines || 0}`)
      .sort();
    return `${turn?.turnKey || ''}|${turn?.totalAdded || 0}|${turn?.totalRemoved || 0}|${parts.join(',')}`;
  }

  async function runByokReview(turn, { silent = false } = {}) {
    if (!turn || state.reviewBusy) return;
    state.reviewBusy = true;
    els.reviewBtn.disabled = true;
    if (!silent) setStatus('正在调用外置模型解读本轮改动...');
    try {
      await apiFetch('/api/review', {
        method: 'POST',
        body: {
          conversationId: state.conversationId,
          turnKey: turn.turnKey,
          workspace: state.workspaceUri,
          auto: silent,
          expectedEditSignature: computeEditSignature(turn),
        },
      });
      state.etag = '';
      await pollTimeline(true);
      setStatus('');
      if (!silent) showToast('已完成本轮改动 AI 解读');
    } catch (err) {
      if (!silent) setStatus(`外置模型解读失败：${err.message}`, true);
    } finally {
      state.reviewBusy = false;
      els.reviewBtn.disabled = false;
    }
  }

  function renderTurnSelect() {
    els.turnSelect.replaceChildren();
    if (!state.turns.length) {
      els.turnSelect.disabled = true;
      els.turnSelect.append(el('option', { value: '', text: '等待本轮改动' }));
      return;
    }
    els.turnSelect.disabled = false;
    const reversed = [...state.turns].reverse();
    for (const turn of reversed) {
      const filesTag = turn.files?.length
        ? ` · ${turn.files.length} 文件 (+${turn.totalAdded || 0}/-${turn.totalRemoved || 0})`
        : ' · 无改动';
      const modeLabel = { 'recent-commit': '最近提交', 'since-baseline': '自基线以来' };
      const label = `${mcp?.codex ? (modeLabel[turn.turnKey] || modeLabel[mcp.reviewMode] || '工作区') : `第 ${turn.turnIndex} 轮`}${filesTag}`;
      els.turnSelect.append(el('option', { value: turn.turnKey, text: label }));
    }
    els.turnSelect.value = state.selectedTurnKey || state.latestEditedTurnKey || state.turns.at(-1).turnKey;
  }

  function renderHighlights(highlights) {
    els.highlightsList.replaceChildren();
    if (!highlights.length) {
      els.highlightsSection.hidden = true;
      return;
    }
    els.highlightsSection.hidden = false;
    for (const h of highlights) {
      const chips = (Array.isArray(h.files) ? h.files : []).map((f) => el('span', { className: 'file-chip', text: f }));
      els.highlightsList.append(
        el('li', { className: 'highlight-item' }, [
          el('div', { className: 'highlight-title', text: h.title || '核心改动' }),
          el('div', { className: 'highlight-why', text: h.why || '' }),
          chips.length ? el('div', { className: 'highlight-files' }, chips) : null,
        ])
      );
    }
  }

  function ignoreButton(text, payload) {
    return el('button', { type: 'button', className: 'link-action', text, onclick: async () => {
      try {
        if (mcp) await mcp.updateIgnore(payload);
        else await apiFetch('/api/ignores/update', { method: 'POST', body: { ...payload, conversationId: state.conversationId, workspace: state.workspaceUri } });
        await pollTimeline(true);
      } catch (error) { showToast(error.message); }
    } });
  }

  function renderFindingDrawers({ turnKey, recheck, ignoreState }) {
    const check = $('recheck-wrap');
    check.replaceChildren();
    check.hidden = !recheck?.items?.length;
    if (!check.hidden) {
      const { stillPresent, notDetected, unverified } = recheck.counts;
      check.append(el('summary', { text: `上轮复查 · 仍存在 ${stillPresent} · 本次未检出 ${notDetected} · 无法确认 ${unverified}` }));
      for (const item of recheck.items) {
        check.append(el('p', { text: [item.label, item.title, item.file, item.lines, item.reason].filter(Boolean).join(' · ') }));
      }
    }
    const drawer = $('ignored-wrap');
    const ignored = ignoreState?.ignoredFindings || [];
    drawer.replaceChildren();
    drawer.hidden = !ignored.length;
    if (drawer.hidden) return;
    drawer.append(el('summary', { text: `已忽略 ${ignored.length} 条（不计为已解决，评分仍按全量发现计算）` }),
      ignoreButton('全部恢复', { turnKey, scope: 'all', op: 'restore-all',
        projectFingerprints: ignored.filter(item => item.ignoreScope === 'project').map(item => item.fingerprint) }));
    for (const item of ignored) {
      const label = [item.ignoreScope === 'project' ? '项目' : '本次', item.title, item.file, item.lines].filter(Boolean).join(' · ');
      drawer.append(el('div', { text: label }, [
        ignoreButton('恢复', { turnKey, scope: item.ignoreScope, op: 'restore', fingerprint: item.fingerprint }),
      ]));
    }
  }

  function renderFindings(findings, files = []) {
    const turn = getSelectedTurn();
    renderFindingDrawers(turn);
    findings = turn.ignoreState?.activeFindings || findings;
    const prompts = findings.map(item => item.refactorPrompt).filter(Boolean);
    const copyAll = $('copy-prompts');
    copyAll.hidden = prompts.length <= 1;
    copyAll.onclick = async () => showToast(await copyText(prompts.map((p, idx) => `${idx + 1}. ${p}`).join('\n')) ? '已复制全部指令' : '复制失败');
    const total = turn.review ? turn.review.totalFindings : turn.staticAnalysis?.totalFindings;
    els.findingsCount.textContent = total > findings.length ? `${findings.length} / 共 ${total}` : String(findings.length);
    els.findingsList.replaceChildren();
    els.findingsEmpty.hidden = findings.length > 0 || turn.ignoreState?.ignoredCount > 0;

    const uriByPath = new Map();
    for (const f of files) {
      if (!f?.uri) continue;
      if (f.relPath) uriByPath.set(f.relPath, f.uri);
      if (f.path) uriByPath.set(f.path, f.uri);
    }
    const canOpenAux = Boolean(window.sidecar?.ui?.toggleAuxPane);

    for (const group of window.vibecraftFindingGroups.groupFindingsByRule(findings)) {
      if (group.count === 1) els.findingsList.append(findingCard(group.items[0]));
      else {
        const groupPrompts = group.items.map(item => item.refactorPrompt).filter(Boolean);
        const sev = ['high', 'medium', 'low'].includes(group.severity) ? group.severity : 'medium';
        els.findingsList.append(el('details', { className: `finding-drawer sev-${sev}` }, [
          el('summary', { text: `${group.title} ×${group.count} 处` }),
          el('button', { type: 'button', className: 'link-action', text: '复制本类全部指令', disabled: !groupPrompts.length,
            onclick: async () => showToast(await copyText(groupPrompts.map((p, idx) => `${idx + 1}. ${p}`).join('\n')) ? '已复制本类指令' : '复制失败') }),
          ...group.items.map(findingCard),
        ]));
      }
    }

    function findingCard(item) {
      const sev = ['high', 'medium', 'low'].includes(item.severity) ? item.severity : 'medium';
      const loc = item.file ? `${item.file}${item.lines ? `:${item.lines}` : ''}` : '';
      const targetUri = item.file ? uriByPath.get(item.file) : '';
      const locNode = loc
        ? (canOpenAux && targetUri
            ? el('button', {
                type: 'button',
                className: 'link-action finding-loc',
                text: loc,
                title: '在 Antigravity 中打开该文件',
                onclick: () => window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: targetUri }),
              })
            : el('div', { className: 'finding-loc', text: loc }))
        : null;
      const actions = item.refactorPrompt
        ? [el('button', {
            type: 'button',
            className: 'link-action',
            text: mcp ? '复制重构指令' : '让 Agent 按此重构',
            onclick: async () => {
              if (mcp) {
                const ok = await copyText(item.refactorPrompt);
                showToast(ok ? '已复制重构指令' : '复制失败，请手动复制');
                return;
              }
              await sendToCurrentAgent(item.refactorPrompt, '已把精准重构指令发送给当前对话 Agent');
            },
          })]
        : [];
      const { id, fingerprint, ruleId, file, lines, title } = item;
      const key = fingerprint || (id != null ? String(id) : '');
      const base = { turnKey: turn.turnKey, op: 'ignore' };
      if (!mcp?.fixedWorkspace && key) actions.push(ignoreButton('本次忽略', { ...base, scope: 'turn', entry: { fingerprint: key, ruleId, file, lines, title } }));
      if (!mcp?.fixedWorkspace && state.workspaceRoot && fingerprint && file && ruleId) actions.push(ignoreButton('项目忽略', { ...base, scope: 'project', entry: { fingerprint, ruleId, file, lines, title } }));
      return el('article', { className: `finding-item sev-${sev}` }, [
          el('div', { className: 'finding-top' }, [
            el('span', { className: 'finding-title', text: item.title || '代码结构建议' }),
            el('span', { className: 'axis-tag', text: AXIS_LABEL[item.axis] || '代码体检' }),
          ]),
          locNode,
          item.explanation ? el('p', { className: 'finding-text', text: item.explanation }) : null,
          item.suggestion ? el('p', { className: 'finding-suggestion', text: `建议：${item.suggestion}` }) : null,
          actions.length ? el('div', { className: 'finding-actions' }, actions) : null,
        ]);
    }
  }

  function renderFiles(turnKey, files, fileNotes) {
    els.filesCount.textContent = String(files.length);
    els.filesList.replaceChildren();
    $('audit-paths').replaceChildren(...files.filter(file => file.action !== 'delete')
      .map(file => el('option', { value: file.relPath || file.path })));

    for (let idx = 0; idx < files.length; idx += 1) {
      const file = files[idx];
      const displayName = file.relPath || file.path || '未命名文件';
      const detailKey = `${turnKey}:${displayName}`;
      const note = fileNotes[file.relPath] || fileNotes[file.path] || '';
      const canOpenFile = Boolean(window.sidecar?.ui?.toggleAuxPane && file.uri);

      const summary = el('summary', { className: 'file-summary' }, [
        el('span', { className: 'file-name', text: displayName, title: displayName }),
        el('span', { className: 'diff-stat' }, [
          el('span', { className: 'stat-add', text: `+${file.addedLines || 0}` }),
          el('span', { className: 'stat-del', text: `-${file.removedLines || 0}` }),
        ]),
      ]);

      const toolbar = el('div', { className: 'file-toolbar' }, [
        el('span', { className: 'file-badge', text: file.action === 'delete' ? '删除文件' : file.action === 'create' ? '新建文件' : '修改文件' }),
        mcp?.codex && file.action !== 'delete' && el('button', {
          type: 'button', className: 'link-action', text: '审查此文件',
          onclick: () => $('workspace-audit-form').audit('file', displayName),
        }),
        canOpenFile
          ? el('button', {
              type: 'button',
              className: 'link-action',
              text: '打开文件',
              onclick: () => window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: file.uri }),
            })
          : null,
      ]);

      const body = el('div', { className: 'file-body' }, [
        note ? el('p', { className: 'file-note', text: note }) : null,
        toolbar,
        renderDiffLines(file.diffText || file.diffPreview),
      ]);

      const shouldOpen = state.openDiffKeys.has(detailKey) || (idx === 0 && !state.closedDiffKeys.has(detailKey));
      const details = el('details', {
        className: 'file-details',
        open: shouldOpen,
      }, [summary, body]);
      details.addEventListener('toggle', () => {
        if (details.open) {
          state.openDiffKeys.add(detailKey);
          state.closedDiffKeys.delete(detailKey);
        } else {
          state.openDiffKeys.delete(detailKey);
          state.closedDiffKeys.add(detailKey);
        }
      });
      els.filesList.append(details);
    }
  }

  $('return-latest').onclick = () => {
    state.selectedTurnKey = state.latestEditedTurnKey;
    renderTurnSelect();
    renderSelectedTurn();
  };

  function renderSelectedTurn() {
    const turn = getSelectedTurn();
    const newer = state.turns.filter(item => item.files?.length && item.turnIndex > turn?.turnIndex).length;
    const banner = $('newer-turns-banner');
    banner.hidden = !newer || !state.latestEditedTurnKey;
    banner.querySelector('span').textContent = `已有 ${newer} 轮新改动`;
    if (!turn) {
      els.emptyState.hidden = false;
      els.turnView.hidden = true;
      $('audit-paths').replaceChildren();
      return;
    }

    els.emptyState.hidden = true;
    els.turnView.hidden = false;

    const activeReview = turn.review || turn.fallbackReview || {};
    const verdict = activeReview.craftVerdict || turn.effectiveVerdict || turn.staticAnalysis || {};
    const isAi = Boolean(turn.review);

    els.sourceBadge.textContent = isAi
      ? (turn.review.source === 'byok' ? '外置 AI 解读' : '内置 Agent 审查')
      : '静态即时体检';
    els.sourceBadge.className = isAi ? 'source-pill ai' : 'source-pill';

    const files = Array.isArray(turn.files) ? turn.files : [];
    els.turnStats.textContent = `${files.length} 文件  +${turn.totalAdded || 0} / -${turn.totalRemoved || 0}`;
    els.headline.textContent = activeReview.headline || `第 ${turn.turnIndex} 轮代码改动`;
    els.summaryBody.textContent = activeReview.summary || '正在整理本轮改动摘要。';

    els.promptStrip.textContent = turn.userPrompt ? `诉求：${turn.userPrompt}` : '';
    els.promptStrip.hidden = !turn.userPrompt;

    const c = turn.coverage || turn.staticAnalysis?.coverage;
    const coverage = $('coverage');
    coverage.hidden = !c || !(c.truncatedFiles || c.skippedUnreadableOrOversizeFiles || c.skippedNonCodeFiles);
    coverage.textContent = coverage.hidden ? '' :
      `已加载 ${c.loadedFiles}/${c.totalFiles} 个文件，已分析代码 ${c.analyzedCodeFiles}/${c.candidateCodeFiles}，截断 ${c.truncatedFiles}，非代码 ${c.skippedNonCodeFiles}，不可读或过大 ${c.skippedUnreadableOrOversizeFiles}`;
    const status = verdict.status || 'good';
    els.verdictPill.textContent = turn.ignoreState?.ignoredCount && status === 'good' ? '含已忽略项' : VERDICT_LABEL[status] || '结构健康';
    els.verdictPill.className = `verdict-pill ${status}`;

    renderMeter(els.cohesionScore, els.cohesionTrack, els.cohesionFill, els.cohesionNote, verdict.cohesionScore, verdict.cohesionNote);
    renderMeter(els.restraintScore, els.restraintTrack, els.restraintFill, els.restraintNote, verdict.restraintScore, verdict.restraintNote);

    const byokReady = Boolean(state.settings?.byokReady);
    els.reviewBtn.textContent = byokReady
      ? (isAi ? '重新用外置 AI 解读' : '外置 AI 静默解读本轮')
      : (isAi ? '让内置 Agent 重新审查' : '让内置 Agent 解读本轮');
    els.askAgentBtn.hidden = !byokReady;

    renderHighlights(Array.isArray(activeReview.changeHighlights) ? activeReview.changeHighlights : []);
    renderFindings(Array.isArray(activeReview.findings) ? activeReview.findings : (turn.staticAnalysis?.findings || []), files);
    if (status === 'na' || status === 'incomplete') els.findingsEmpty.hidden = true;
    renderFiles(turn.turnKey, files, activeReview.fileNotes && typeof activeReview.fileNotes === 'object' ? activeReview.fileNotes : {});
  }

  const PROD_CODE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|cxx|h|hpp|cs|rb|php|vue|svelte|sh|bash|zsh|ps1)$/i;
  const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

  function countProductionLines(files) {
    let total = 0;
    for (const f of Array.isArray(files) ? files : []) {
      const name = String(f?.relPath || f?.path || '').replace(/\\/g, '/');
      if (!PROD_CODE_RE.test(name) || TEST_PATH_RE.test(name)) continue;
      total += (f.addedLines || 0) + (f.removedLines || 0);
    }
    return total;
  }

  function maybeTriggerSilentByok(turns, settings) {
    if (!settings || settings.reviewMode !== 'byok-silent' || !settings.byokReady || state.reviewBusy) {
      return;
    }
    const latest = turns.at(-1);
    if (!latest || latest.review || !latest.finalizedAt || latest.editConfidence === 'unconfirmed' || !latest.files?.length) return;
    const changed = countProductionLines(latest.files);
    if (changed < (settings.minChangedLinesForAuto ?? 6)) return;
    const dedupeKey = `${state.conversationId}:${computeEditSignature(latest)}`;
    if (state.autoByokTriggered.has(dedupeKey)) return;
    state.autoByokTriggered.add(dedupeKey);
    void runByokReview(latest, { silent: true });
  }

  async function pollTimeline(force = false) {
    const seq = ++state.pollSeq;
    const params = new URLSearchParams();
    if (state.conversationId) params.set('conversationId', state.conversationId);
    if (state.workspaceUri) params.set('workspace', state.workspaceUri);
    if (!force && state.etag) params.set('etag', state.etag);

    try {
      const data = mcp
        ? await mcp.timeline(force ? '' : state.etag)
        : await apiFetch(`/api/timeline?${params.toString()}`);
      if (seq !== state.pollSeq) return;
      if (mcp && data.conversationId && data.conversationId !== mcp.conversationId) return;
      els.liveDot.classList.remove('stale');
      state.lastSyncAt = new Date().toLocaleTimeString();
      $('sync-status').hidden = true;
      els.liveDot.setAttribute('aria-label', '已连接');
      if (mcp?.codex) {
        if (!data.unchanged && !mcp.fixedWorkspace) renderProject(data);
        syncAudit?.(data.auditHistory);
      }
      if (data.unchanged) return true;

      const prevAutoTarget = state.latestEditedTurnKey || state.turns.at(-1)?.turnKey || '';
      const wasTrackingLatest = !state.selectedTurnKey || state.selectedTurnKey === prevAutoTarget;

      state.workspaceRoot = data.workspaceRoot || '';
      state.etag = data.etag || '';
      state.pluginRoot = data.pluginRoot || state.pluginRoot;
      state.settings = data.settings || state.settings;
      state.turns = Array.isArray(data.turns) ? data.turns : [];

      const computedEditedKey =
        data.latestEditedTurnKey ||
        [...state.turns].reverse().find((t) => Array.isArray(t.files) && t.files.length > 0)?.turnKey ||
        '';
      state.latestEditedTurnKey = computedEditedKey;
      const preferredKey = computedEditedKey || data.latestTurnKey || state.turns.at(-1)?.turnKey || '';

      if (wasTrackingLatest || !state.turns.some((t) => t.turnKey === state.selectedTurnKey)) {
        state.selectedTurnKey = preferredKey;
      }

      renderTurnSelect();
      renderSelectedTurn();
      maybeTriggerSilentByok(state.turns, state.settings);
      return true;
    } catch (error) {
      if (seq !== state.pollSeq) return;
      els.liveDot.classList.add('stale');
      els.liveDot.setAttribute('aria-label', '同步失败');
      $('sync-status').hidden = false;
      $('sync-status').textContent = state.lastSyncAt
        ? `同步失败（上次成功 ${state.lastSyncAt}）· ${error.message}`
        : `同步失败 · ${error.message}`;
      return false;
    }
  }

  function populateSettingsDialog() {
    const s = state.settings || {
      reviewMode: 'manual',
      minChangedLinesForAuto: 6,
      syncArtifactCard: true,
      inlineSummaryCard: true,
      aiProvider: 'openai',
      aiBaseUrl: '',
      aiModel: '',
      hasApiKey: false,
      aiApiKeyMasked: '',
    };
    for (const radio of els.settingsForm.querySelectorAll('input[name="reviewMode"]')) {
      radio.checked = radio.value === s.reviewMode;
    }
    els.minLinesInput.value = String(s.minChangedLinesForAuto ?? 6);
    els.syncArtifactCheck.checked = s.syncArtifactCard !== false;
    els.inlineSummaryCheck.checked = s.inlineSummaryCard !== false;
    els.aiProvider.value = s.aiProvider || 'openai';
    els.aiBaseUrl.value = s.aiBaseUrl || '';
    els.aiModel.value = s.aiModel || '';
    els.aiKey.value = '';
    els.clearKeyCheck.checked = false;
    els.aiKeyStatus.textContent = s.hasApiKey ? `（已保存：${s.aiApiKeyMasked}）` : '（未配置）';
    els.settingsError.hidden = true;
    els.settingsError.textContent = '';
  }

  function installDialogLightDismissFallback(dialog) {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e); });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    });
  }

  // Event bindings
  els.turnSelect.addEventListener('change', () => {
    state.selectedTurnKey = els.turnSelect.value;
    setStatus('');
    renderSelectedTurn();
  });

  els.refreshBtn.addEventListener('click', async () => {
    const refreshed = await pollTimeline(true);
    if (refreshed !== undefined) showToast(refreshed ? '已刷新本轮改动' : '刷新失败');
  });

  els.reviewBtn.addEventListener('click', () => {
    const turn = getSelectedTurn();
    if (!turn) return;
    if (state.settings?.byokReady) {
      void runByokReview(turn);
    } else {
      void sendToCurrentAgent(buildAgentReviewPrompt(turn), '已通知内置审查子 Agent 解读本轮改动');
    }
  });

  els.askAgentBtn.addEventListener('click', () => {
    const turn = getSelectedTurn();
    if (!turn) return;
    void sendToCurrentAgent(buildAgentReviewPrompt(turn), '已通知内置审查子 Agent 复查本轮改动');
  });

  els.settingsBtn.addEventListener('click', () => {
    populateSettingsDialog();
    els.settingsDialog.showModal();
  });

  const closeSettings = () => els.settingsDialog.close();
  els.dialogCloseBtn.addEventListener('click', closeSettings);
  els.dialogCancelBtn.addEventListener('click', closeSettings);
  els.settingsDialog.addEventListener('close', () => {
    els.settingsDialog.returnValue = '';
  });
  installDialogLightDismissFallback(els.settingsDialog);

  els.settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    els.settingsError.hidden = true;
    const modeInput = els.settingsForm.querySelector('input[name="reviewMode"]:checked');
    const patch = {
      reviewMode: modeInput ? modeInput.value : 'auto-agent',
      minChangedLinesForAuto: Number(els.minLinesInput.value || 6),
      syncArtifactCard: els.syncArtifactCheck.checked,
      inlineSummaryCard: els.inlineSummaryCheck.checked,
      aiProvider: els.aiProvider.value,
      aiBaseUrl: els.aiBaseUrl.value.trim(),
      aiModel: els.aiModel.value.trim(),
      clearApiKey: els.clearKeyCheck.checked,
    };
    if (els.aiKey.value.trim()) {
      patch.aiApiKey = els.aiKey.value.trim();
    }
    try {
      const res = await apiFetch('/api/settings/update', { method: 'POST', body: patch });
      state.settings = res.settings;
      els.settingsDialog.close('saved');
      showToast(
        res.settings?.apiKeyClearedDueToEndpointChange
          ? '已切换服务地址，为防密钥泄漏已清空旧 Key，请重新填写'
          : '设置已保存'
      );
      void pollTimeline(true);
    } catch (err) {
      els.settingsError.textContent = err.message;
      els.settingsError.hidden = false;
    }
  });

  let syncAudit;
  let projectSwitchSeq = 0;
  let registered = [];
  let recent = [];
  const recentKey = 'vibecraft.recentProjects';

  function projectOptions() {
    const select = $('codex-project');
    select.replaceChildren(new Option('选择项目', ''));
    for (const path of new Set([mcp.workspaceRoot, ...recent, ...registered])) {
      if (path) select.add(new Option(path, path));
    }
    select.value = mcp.workspaceRoot;
    select.title = mcp.workspaceRoot;
  }

  function renderProject(data) {
    const root = mcp.workspaceRoot;
    if (root) {
      recent = [root, ...recent.filter(path => path !== root)].slice(0, 5);
      try { localStorage.setItem(recentKey, JSON.stringify(recent)); } catch {}
    }
    projectOptions();
    const sha = data.latestCommit?.shortSha || String(data.latestCommit || '').slice(0, 7);
    const working = mcp.reviewMode === 'working';
    $('codex-working').disabled = working || !root;
    const canBaseline = Boolean(root) && data.isGitRepo !== false;
    $('codex-baseline-capture').hidden = !canBaseline || mcp.hasBaseline;
    $('codex-baseline-view').hidden = $('codex-baseline-clear').hidden = !canBaseline || !mcp.hasBaseline;
    $('codex-baseline-view').disabled = mcp.reviewMode === 'since-baseline';
    $('codex-recent').disabled = mcp.reviewMode === 'recent-commit' || !sha;
    $('codex-recent').textContent = sha ? '最近提交 · ' + sha : '最近提交';
    $('view-recent').hidden = !working || !sha || Boolean(data.turns?.length);
    $('view-recent').textContent = '查看最近一次提交 · ' + sha;
  }

  function initProjects() {
    $('codex-project-bar').hidden = false;
    try { recent = JSON.parse(localStorage.getItem(recentKey) || '[]').filter(path => typeof path === 'string').slice(0, 5); } catch {}
    projectOptions();
    void mcp.listProjects().then(paths => { registered = paths; projectOptions(); }).catch(() => {});
    async function switchProject(path, mode) {
      const seq = ++projectSwitchSeq;
      try {
        if (mode) await mcp.setReviewMode(mode);
        else if (path) await mcp.loadWorkspace(path);
        if (seq === projectSwitchSeq) $('codex-path-form').hidden = true;
      } catch (error) {
        if (seq === projectSwitchSeq) showToast(error.message);
      } finally {
        if (seq === projectSwitchSeq) projectOptions();
      }
    }
    $('codex-project').onchange = event => switchProject(event.target.value);
    $('codex-custom').onclick = () => {
      const form = $('codex-path-form');
      form.hidden = !form.hidden;
      if (!form.hidden) $('codex-path').focus();
    };
    $('codex-path-form').onsubmit = event => {
      event.preventDefault();
      void switchProject($('codex-path').value.trim());
    };
    $('codex-baseline-view').onclick = () => switchProject(null, 'since-baseline');
    for (const action of ['capture', 'clear']) {
      $('codex-baseline-' + action).onclick = () => mcp.manageBaseline(action).catch(error => showToast(error.message));
    }
    $('codex-working').onclick = () => switchProject(null, 'working');
    $('codex-recent').onclick = $('view-recent').onclick = () => switchProject(null, 'recent-commit');
  }

  function initWorkspaceAudit() {
    const panel = $('workspace-audit');
    const form = $('workspace-audit-form');
    const mode = $('workspace-audit-mode');
    const input = $('workspace-audit-input');
    const button = $('workspace-audit-submit');
    const status = $('workspace-audit-status');
    const report = $('workspace-audit-report');
    const actions = $('workspace-audit-actions');
    const copyBtn = $('workspace-audit-copy');
    const clearBtn = $('workspace-audit-clear');
    const retry = $('workspace-audit-retry');
    const fix = $('workspace-audit-fix-prompt');
    const cancel = $('workspace-audit-cancel');
    const history = $('workspace-audit-history');
    const stale = $('workspace-audit-stale');
    let entries = [];
    let current;
    let controller;
    let timer;
    let root;
    let cleared = false;

    function display(job) {
      current = job;
      const done = job?.status === 'done';
      report.replaceChildren();
      if (done) window.vibecraftMarkdown.renderMarkdown(report, job.report);
      report.hidden = copyBtn.hidden = fix.hidden = !done;
      actions.hidden = !job;
      retry.hidden = false;
      retry.textContent = done ? '重新审查' : '重试';
      status.hidden = done || !job;
      status.classList.toggle('refactor', job?.status === 'error');
      status.textContent = job?.error || (job?.status === 'cancelled' ? '审查已取消' : '');
      stale.hidden = !done || !['stale', 'unknown'].includes(job.staleStatus);
      stale.dataset.status = job?.staleStatus || '';
      stale.querySelector('span').textContent = job?.staleStatus === 'stale'
        ? '审查后代码已变化，以下结论可能已过期' : '无法确认当前报告是否最新';
      history.selectedIndex = entries.findIndex(item => item.id === job?.id);
    }
    function setHistory(items) {
      entries = (items || []).slice(0, 3);
      history.replaceChildren(...entries.map((job, i) =>
        new Option(new Date(job.finishedAt).toLocaleString() + ' · ' + job.mode, i)));
      history.hidden = entries.length < 2;
      history.selectedIndex = entries.findIndex(item => item.id === current?.id);
    }
    syncAudit = items => {
      if (mcp.fixedWorkspace) sync();
      if (controller) return;
      if (items) setHistory(items);
      if (!current && !cleared && entries.length) display(entries[0]);
      const selected = current;
      if (selected?.status === 'done' && mcp.getAudit) {
        void mcp.getAudit(selected.id).then(job => {
          if (selected === current && !controller && job?.staleStatus !== selected.staleStatus)
            display(job || { ...selected, staleStatus: 'unknown' });
        }).catch(() => {
          if (selected === current && !controller) display({ ...selected, staleStatus: 'unknown' });
        });
      }
    };
    history.onchange = () => { display(entries[Number(history.value)]); syncAudit(); };
    clearBtn.onclick = () => { cleared = true; display(null); };
    copyBtn.onclick = async () => showToast(await copyText(current.report) ? '已复制审查结果' : '复制失败');
    fix.onclick = async () => {
      const prompt = typeof window.buildAuditFixPrompt === 'function'
        ? window.buildAuditFixPrompt(current.report, current) : current.report;
      showToast(await copyText(prompt) ? '已复制待核实修复指令' : '复制失败');
    };
    cancel.onclick = () => { controller?.abort(); cancel.disabled = true; };
    form.audit = (scope, text) => {
      if (button.disabled) return;
      mode.value = scope;
      mode.dispatchEvent(new Event('change'));
      input.value = text || '';
      panel.scrollIntoView({ block: 'nearest' });
      form.requestSubmit();
    };
    retry.onclick = $('workspace-audit-rerun-stale').onclick = () => { if (current) form.audit(current.mode, current.text); };
    const fields = {
      all: ['审查整个项目', ''],
      file: ['审查这个文件', '文件相对路径，例如 src/app.js'],
      business: ['解释业务代码', '描述一个业务，例如订单如何退款'],
    };
    mode.addEventListener('change', () => {
      const [label, hint] = fields[mode.value];
      if (mode.value === 'file') input.setAttribute('list', 'audit-paths');
      else input.removeAttribute('list');
      button.textContent = label;
      input.value = '';
      input.hidden = !hint;
      input.required = Boolean(hint);
      input.placeholder = hint;
      input.setAttribute('aria-label', hint);
    });
    function busy(value) {
      button.disabled = mode.disabled = input.disabled = history.disabled = value;
      cancel.hidden = !value;
      cancel.disabled = false;
      if (!value) clearInterval(timer);
    }
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (controller) return;
      const task = controller = new AbortController();
      const request = { mode: mode.value, text: input.value.trim() };
      let progress = { startedAt: Date.now() };
      display(null);
      busy(true);
      status.hidden = false;
      function tick() {
        const seconds = Math.floor((Date.now() - progress.startedAt) / 1000);
        status.textContent = 'Codex 正在审查' + mode.selectedOptions[0].textContent +
          (progress.stage ? ' · ' + progress.stage : '') + (seconds >= 2 ? '（已用 ' + seconds + 's）' : '') + '…';
      }
      tick();
      timer = setInterval(tick, 1000);
      try {
        const job = await mcp.auditWorkspace(request.mode, request.text, {
          signal: task.signal, onJob: job => { progress = job; },
        });
        if (controller !== task) return;
        setHistory(job.history);
        display(job);
      } catch (error) {
        if (controller === task) display(task.signal.aborted ? { ...request, status: 'cancelled' } : { ...request, status: 'error', error: error.message });
      } finally {
        if (controller === task) {
          controller = null;
          busy(false);
        }
      }
    });
    function sync() {
      panel.hidden = !mcp.workspaceRoot;
      if (root === mcp.workspaceRoot) return;
      root = mcp.workspaceRoot;
      controller = null;
      busy(false);
      cleared = false;
      setHistory([]);
      display(null);
      mode.value = 'all';
      mode.dispatchEvent(new Event('change'));
    }
    sync();
    window.addEventListener('vibecraft-timeline', sync);
  }

  async function init() {
    if (mcp) {
      els.settingsBtn.hidden = true;
      els.reviewBtn.hidden = true;
      els.emptyState.querySelector('.empty-hints').hidden = true;
      const title = els.emptyState.querySelector('.empty-title');
      const description = els.emptyState.querySelector('.empty-desc');
      const emptyDescription = description.textContent.trim();
      if (mcp.codex) {
        if (!mcp.fixedWorkspace) initProjects();
        initWorkspaceAudit();
        els.turnSelect.setAttribute('aria-label', '工作区改动');
        els.refreshBtn.setAttribute('aria-label', '刷新工作区改动');
        els.refreshBtn.title = '刷新工作区改动';
        els.liveDot.title = '实时同步工作区改动';
        document.querySelector('#highlights-title').textContent = '工作区改动拆解';
      }
      const attach = el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: mcp.codex ? '加载当前项目' : '加载当前会话',
        onclick: async () => {
          try {
            await mcp.requestCurrentConversation();
          }
          catch (error) { showToast(error.message); }
        },
      });
      els.emptyState.append(attach);
      function syncConversation() {
        const id = mcp.conversationId;
        attach.hidden = Boolean(id);
        title.textContent = mcp.codex
          ? (id ? (mcp.reviewMode === 'since-baseline' ? '自基线以来没有改动' : '工作区没有待提交改动') : '加载当前项目的改动')
          : (id ? '本会话还没有代码改动' : '加载当前会话的改动');
        description.textContent = id && !mcp.codex ? emptyDescription : '加载后可在这里查看改动摘要、评分和逐文件差异。';
        if (id !== state.conversationId || (mcp.codex && state.root !== mcp.workspaceRoot)) {
          state.root = mcp.workspaceRoot;
          state.turns = [];
          state.lastSyncAt = '';
          $('view-recent').hidden = true;
          renderTurnSelect();
          renderSelectedTurn();
          Object.assign(state, { conversationId: id, selectedTurnKey: '', latestEditedTurnKey: '', etag: '' });
          state.openDiffKeys.clear();
          state.closedDiffKeys.clear();
        }
      }
      syncConversation();
      window.addEventListener('vibecraft-timeline', () => {
        syncConversation();
        void pollTimeline(true);
      });
    }
    const params = new URLSearchParams(window.location.search);
    state.conversationId = mcp?.conversationId || window.sidecar?.conversationId || params.get('conversationId') || '';

    if (window.sidecar?.getWorkspaceUris) {
      try {
        const uris = await window.sidecar.getWorkspaceUris();
        state.workspaceUri = uris?.[0] || '';
      } catch {}
      window.sidecar.onWorkspaceChange?.((uris) => {
        const next = uris?.[0] || '';
        if (next !== state.workspaceUri) {
          state.workspaceUri = next;
          state.etag = '';
          void pollTimeline(true);
        }
      });
    }

    await pollTimeline(true);
    setInterval(() => {
      if (!document.hidden) void pollTimeline(false);
    }, mcp?.codex ? 6000 : 2500);
  }

  void init();
})();
