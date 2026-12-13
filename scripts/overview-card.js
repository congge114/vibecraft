import { appendInline, renderMarkdown } from '../lib/safe-markdown.mjs';

// Runs in the desktop renderer. Keep the payload as plain text in the DOM.

function currentConversationId() {
  if (location.protocol === 'app:') return document.title;
  const parts = location.pathname.split('/');
  return parts[1] === 'c' ? parts[2] : '';
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function cardStyles() {
  return [
    ':host { color-scheme: light dark; --good: light-dark(#157044, #73d9a4); --watch: light-dark(#8c5b00, #f6c365); --refactor: light-dark(#aa302f, #ff9694); font-size: 12px; line-height: 1.5; }',
    'button, select, input { font: inherit; color: inherit; box-sizing: border-box; }',
    'select, input { width: 100%; border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 5px; padding: 4px 7px; background: color-mix(in srgb, currentColor 5%, transparent); }',
    'option { background: Canvas; color: CanvasText; }',
    'button { cursor: pointer; border: 1px solid color-mix(in srgb, currentColor 32%, transparent); border-radius: 5px; padding: 4px 8px; background: transparent; font-size: 12px; }',
    'button:hover:not(:disabled) { background: color-mix(in srgb, currentColor 10%, transparent); }',
    'button:disabled { cursor: default; opacity: .55; }',
    '[hidden] { display: none !important; }',
    'h3, h4, p { margin: 0; }',
    'h3 { margin-bottom: 6px; font-size: 13px; }',
    'h4 { font-size: 12px; }',
    'summary { cursor: pointer; font-weight: 600; }',
    'ul, ol { margin: 3px 0; padding-inline-start: 18px; }',
    '.row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 7px; }',
    '.row select { width: auto; max-width: 100%; }',
    '.pill { border-radius: 4px; padding: 0 5px; background: color-mix(in srgb, currentColor 10%, transparent); }',
    '.na, .incomplete { color: inherit; opacity: .75; } .good { color: var(--good); } .watch { color: var(--watch); } .refactor { color: var(--refactor); }',
    '.muted { opacity: .78; }',
    '.prompt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.stack { display: grid; gap: 6px; }',
    '.meters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }',
    '.meter-label { display: flex; justify-content: space-between; gap: 3px; }',
    '.track { margin-top: 3px; height: 4px; border-radius: 3px; background: color-mix(in srgb, currentColor 15%, transparent); }',
    '.bar { height: 100%; border-radius: inherit; background: currentColor; }',
    '.finding, .file, .output { padding: 6px 8px; background: color-mix(in srgb, currentColor 5%, transparent); border-radius: 5px; }',
    '.finding { border-inline-start: 3px solid var(--severity); }',
    '.file details { margin-top: 3px; }',
    '.diff, .output { max-height: 35vh; overflow: auto; }',
    '.diff { margin: 3px 0 0; white-space: pre; }',
    '.diff span { display: block; }',
    '.output { display: grid; gap: 5px; }',
    'code { font-size: .95em; background: color-mix(in srgb, currentColor 8%, transparent); }',
    '[data-slot=form] { margin-top: 10px; }',
    'form { margin-top: 6px; }',
    '.update-row { margin-top: 10px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
  ].join('\n');
}

async function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch { /* Fallback to execCommand in app:// Electron windows. */ }
  }
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;inset:-9999px;opacity:0';
  document.body.append(area);
  area.select();
  const ok = document.execCommand?.('copy');
  area.remove();
  if (!ok) throw new Error('copy failed');
}

function copyButton(label, value) {
  const node = element('button', label);
  node.type = 'button';
  let timer;
  node.onclick = async event => {
    if (!event.isTrusted) return;
    try {
      await copyTextToClipboard(value());
      node.textContent = '已复制';
    } catch {
      node.textContent = '复制失败';
    }
    clearTimeout(timer);
    timer = setTimeout(() => { node.textContent = label; }, 1500);
  };
  return node;
}

// Codex retains inactive threads in the DOM. Only use the panel with a visible layout.
function visibleCodexPanel() {
  return Array.from(document.querySelectorAll('[data-summary-panel-variant="summary"]'))
    .find(panel => panel.getClientRects().length && panel.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
}

function localThreadId(panel) {
  if (!panel) return '';
  for (let parent = panel.parentElement; parent; parent = parent.parentElement) {
    const ids = parent.querySelectorAll('[data-above-composer-conversation-id]');
    if (ids.length === 1) return ids[0].dataset.aboveComposerConversationId;
    if (ids.length > 1) break;
  }
  const row = document.querySelector('[data-app-action-sidebar-thread-active="true"][data-app-action-sidebar-thread-host-id="local"]');
  return row?.dataset.appActionSidebarThreadId?.replace(/^local:/, '') || '';
}

function identifyProject() {
  const panel = visibleCodexPanel();
  const rows = panel?.querySelector('header')?.closest('section')?.innerText.split('\n');
  return rows?.find(line => line.includes(' · '))?.split(' · ')[0] || '';
}

export const codexProjectExpression = `(() => { ${visibleCodexPanel} return (${identifyProject})(); })()`;

export const codexContextExpression = `(() => { ${visibleCodexPanel} ${localThreadId} ${identifyProject}
  const panel = visibleCodexPanel();
  return panel ? { project: identifyProject(), threadId: localThreadId(panel) } : null;
})()`;

function findOverviewHost(panel) {
  if (panel.hasAttribute('data-summary-panel-variant')) {
    return panel.querySelector('header')?.closest('section')?.parentElement || panel;
  }
  const row = panel.querySelector('[data-testid^="overview-panel-row-"]');
  for (let node = row?.parentElement; node && node !== panel; node = node.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) return node;
  }
  return panel;
}

function ensureOverviewCard(panel) {
  let card = document.querySelector('[data-vibecraft-overview]');
  if (card && !panel.contains(card)) {
    card.remove();
    card = null;
  }
  if (!card) {
    card = document.createElement('section');
    card.dataset.vibecraftOverview = '';
    card.setAttribute('aria-label', 'VibeCraft 改动解释');
    Object.assign(card.style, {
      padding: '12px 14px',
      borderTop: '1px solid var(--border, color-mix(in srgb, currentColor 15%, transparent))',
      color: 'inherit',
      minWidth: '0',
      overflowWrap: 'anywhere',
      display: 'block',
      flex: '0 0 auto',
      order: '1',
    });
  }
  const host = findOverviewHost(panel);
  if (card.parentElement !== host) host.append(card);
  if (!card.shadowRoot) {
    card.replaceChildren();
    card.attachShadow({ mode: 'open' });
  }
  return card;
}

function ensureCardLayout(card, view) {
  if (card.dataset.layoutVersion === '2' && view.querySelector('[data-role="turn-header"]')) return;
  delete card.dataset.formConversationId;
  delete card.dataset.summarySignature;
  delete card.dataset.updateSignature;
  card.dataset.layoutVersion = '2';

  const styles = document.createElement('style');
  styles.textContent = cardStyles();
  const header = element('header');
  header.append(element('h3', 'VibeCraft 改动解释'));

  const summarySlot = element('div', null, 'stack');
  summarySlot.dataset.slot = 'summary';
  const turnHeader = element('div', null, 'row');
  turnHeader.dataset.role = 'turn-header';
  const turnSelect = element('select');
  turnSelect.setAttribute('aria-label', '切换改动轮次');
  turnSelect.onchange = event => {
    if (event.isTrusted && card.dataset.conversationId === currentConversationId()) {
      card.selectedTurnKey = turnSelect.value;
    }
  };
  turnHeader.append(element('span'), element('span'), turnSelect);
  summarySlot.append(turnHeader, element('div', null, 'stack'));

  const formSlot = element('details');
  formSlot.dataset.slot = 'form';
  formSlot.dataset.section = 'workspace-audit';
  const formLabel = element('summary', '工作区审查');
  formLabel.onclick = () => { formSlot.dataset.userOpen = String(!formSlot.open); };
  formSlot.append(formLabel);

  const updateSlot = element('footer');
  updateSlot.dataset.slot = 'updates';
  view.replaceChildren(styles, header, summarySlot, formSlot, updateSlot);
}

function mountWorkspaceForm(card, formSlot, conversationId) {
  formSlot.querySelector('form')?.remove();
  delete formSlot.dataset.userOpen;
  delete formSlot.dataset.autoOpen;

  const form = element('form', null, 'stack');
  const mode = document.createElement('select');
  mode.setAttribute('aria-label', '审查范围');
  for (const [value, label] of [['all', '整个项目'], ['file', '指定文件'], ['business', '按业务描述']]) {
    mode.add(new Option(label, value));
  }
  const input = document.createElement('input');
  input.maxLength = 2000;
  const paths = element('datalist');
  paths.id = 'audit-paths';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.dataset.role = 'review-submit';

  const output = element('div', null, 'output');
  output.dataset.role = 'review-output';
  output.setAttribute('role', 'status');

  const controls = element('div', null, 'row');
  controls.dataset.role = 'review-controls';
  const clearResult = element('button', '清空');
  clearResult.type = 'button';
  clearResult.onclick = event => {
    if (!event.isTrusted || conversationId !== currentConversationId()) return;
    card.clearWorkspaceReview = true;
    output.replaceChildren();
    output.message = '';
    output.hidden = true;
    controls.hidden = true;
  };
  const retry = element('button', '重试');
  retry.type = 'button';
  retry.onclick = event => {
    if (event.isTrusted && form.failedRequest) form.audit(form.failedRequest);
  };
  controls.append(copyButton('复制结果', () => output.message), retry, clearResult);

  const draft = { mode: 'all' };
  const placeholders = { file: '文件相对路径，如 src/login.ts', business: '例如，订单取消后如何退款？' };
  const submitLabels = { all: '审查整个项目', file: '审查这个文件', business: '解释业务代码' };
  function syncMode() {
    draft.mode = mode.value;
    input.hidden = mode.value === 'all';
    input.required = !input.hidden;
    if (mode.value === 'file') input.setAttribute('list', paths.id);
    else input.removeAttribute('list');
    input.placeholder = placeholders[mode.value] || '';
    input.setAttribute('aria-label', input.placeholder);
    input.value = draft[mode.value] || '';
    submit.textContent = submitLabels[mode.value];
    card.reviewDraft = draft;
  }
  mode.onchange = syncMode;
  input.oninput = () => { draft[mode.value] = input.value; };
  syncMode();

  function submitReview(reqMode, reqText) {
    if (submit.disabled || conversationId !== currentConversationId()) return;
    delete card.clearWorkspaceReview;
    card.reviewRequest = { mode: reqMode, text: String(reqText || '').trim() };
    submit.disabled = true;
    output.classList.remove('refactor');
    output.textContent = '正在提交…';
    output.hidden = false;
    output.message = '正在提交…';
    controls.hidden = true;
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (!event.isTrusted) return;
    submitReview(mode.value, input.value);
  };
  form.audit = request => {
    if (submit.disabled || conversationId !== currentConversationId()) return;
    const reqMode = ['all', 'file', 'business'].includes(request?.mode) ? request.mode : 'all';
    const reqText = String(request?.text || '').trim();
    if (reqMode !== 'all' && !reqText) return;
    draft[reqMode] = reqText;
    mode.value = reqMode;
    syncMode();
    formSlot.open = true;
    submitReview(reqMode, reqText);
  };
  form.append(mode, input, paths, submit, output, controls);
  formSlot.append(form);
  card.dataset.formConversationId = conversationId;
}

function updateWorkspaceForm(card, view, formSlot, conversationId, review, update, pending) {
  if (!update || (update.codex && !update.canAudit && !update.workspace)) {
    formSlot.hidden = true;
    return;
  }
  formSlot.hidden = false;
  if (card.dataset.formConversationId !== conversationId) {
    mountWorkspaceForm(card, formSlot, conversationId);
  }
  const submitBtn = formSlot.querySelector('[data-role="review-submit"]');
  const outputBox = formSlot.querySelector('[data-role="review-output"]');
  const form = formSlot.querySelector('form');
  const paths = form.querySelector('datalist');
  const names = (review?.files || []).filter(file => file.action !== 'delete').map(file => file.path);
  const signature = JSON.stringify(names);
  if (paths.signature !== signature) {
    paths.replaceChildren(...names.map(name => new Option(name, name)));
    paths.signature = signature;
  }
  const wsState = update.workspace;
  const autoOpen = String(!review || Boolean(wsState?.busy || wsState?.report || wsState?.error || wsState?.message || pending.reviewRequest));
  if (formSlot.dataset.autoOpen !== autoOpen) {
    formSlot.open = autoOpen === 'true' || formSlot.dataset.userOpen === 'true' || formSlot.contains(view.activeElement);
    formSlot.dataset.autoOpen = autoOpen;
  }
  submitBtn.disabled = Boolean(wsState?.busy || pending.reviewRequest);
  const modeLabel = { all: '整个项目', file: '指定文件', business: '按业务描述' }[wsState?.mode];
  const elapsedSec = wsState?.busy && wsState?.startedAt ? Math.max(0, Math.floor((Date.now() - wsState.startedAt) / 1000)) : 0;
  const failed = wsState?.status === 'error' && !submitBtn.disabled;
  form.failedRequest = failed ? wsState : null;
  let nextMsg = (failed ? wsState.error : wsState?.report) || wsState?.message || '';
  if (pending.clearWorkspaceReview) nextMsg = '';
  else if (wsState?.busy) nextMsg = `${update.codex ? 'Codex' : 'AGY'} 正在审查${modeLabel || '工作区'}${elapsedSec >= 2 ? `（已用 ${elapsedSec}s）` : ''}…`;
  else if (pending.reviewRequest) nextMsg = '正在提交…';

  outputBox.classList.toggle('refactor', failed);
  if (outputBox.message !== nextMsg || outputBox.failed !== failed) {
    outputBox.failed = failed;
    if (failed) outputBox.textContent = nextMsg;
    else renderMarkdown(outputBox, nextMsg);
    outputBox.message = nextMsg;
  }
  outputBox.hidden = !nextMsg;
  const controls = form.querySelector('[data-role="review-controls"]');
  controls.hidden = !nextMsg || submitBtn.disabled;
  controls.children[0].hidden = failed;
  controls.children[1].hidden = !failed;
}

function renderMeter(label, score) {
  if (!Number.isFinite(score)) {
    const title = element('div', null, 'meter-label');
    title.append(element('span', label), element('strong', '—', 'muted'));
    return title;
  }
  const tone = score >= 75 ? 'good' : score >= 55 ? 'watch' : 'refactor';
  const node = element('div');
  const title = element('div', null, 'meter-label');
  title.append(element('span', label), element('strong', score, tone));
  const track = element('div', null, 'track');
  track.setAttribute('aria-hidden', 'true');
  const bar = element('div', null, `bar ${tone}`);
  bar.style.width = `${Number.isFinite(score) ? score : 0}%`;
  track.append(bar);
  node.append(title, track);
  return node;
}

function renderDisclosure(label, key, content, expanded, defaultOpen = false) {
  const details = element('details');
  details.dataset.section = key;
  details.open = expanded.get(key) ?? defaultOpen;
  details.append(element('summary', label), content);
  return details;
}

function renderFindingCard(finding) {
  const entry = element('article', null, 'finding stack');
  const tone = { high: 'refactor', medium: 'watch', low: 'good' }[finding.severity] || 'watch';
  entry.style.setProperty('--severity', `var(--${tone})`);
  const heading = element('div', null, 'row');
  heading.append(element('strong', finding.title));
  const axisLabels = {
    duplication: '重复/封装',
    cohesion: '重复/封装',
    overengineering: '过度设计',
    restraint: '过度设计',
    readability: '可读性',
  };
  const axis = axisLabels[finding.axis] || finding.axis;
  if (axis) heading.append(element('span', axis, 'pill'));
  if (finding.location) heading.append(copyButton(finding.location, () => finding.location));
  entry.append(heading);
  if (finding.explanation) entry.append(element('p', finding.explanation));
  if (finding.suggestion) entry.append(element('p', finding.suggestion, 'muted'));
  if (finding.refactorPrompt) {
    const actions = element('div', null, 'row');
    actions.append(copyButton('复制重构指令', () => finding.refactorPrompt));
    entry.append(actions);
  }
  return entry;
}

function renderFileCard(file, expanded, canAudit, snapshot) {
  const entry = element('article', null, 'file');
  const heading = element('div', null, 'row');
  const actionLabel = file.action === 'delete' ? '删除' : ['create', 'created', 'new', 'write', 'add'].includes(file.action) ? '新建' : '修改';
  heading.append(
    element('span', actionLabel, 'pill'),
    element('strong', file.path),
    element('span', `+${file.addedLines}`, 'good'),
    element('span', `-${file.removedLines}`, 'refactor'),
  );
  entry.append(heading);
  if (canAudit) {
    const audit = element('button', '审查此文件');
    audit.type = 'button';
    audit.disabled = file.action === 'delete';
    audit.onclick = event => {
      if (!event.isTrusted) return;
      entry.getRootNode().querySelector('[data-slot="form"] form')?.audit({ mode: 'file', text: file.path });
    };
    heading.append(audit);
  }
  if (snapshot) return entry;
  if (file.note) entry.append(element('p', file.note, 'muted'));
  if (!file.diffLines.length) return entry;
  const diff = element('pre', null, 'diff');
  for (const line of file.diffLines) {
    const tone = line.startsWith('+') ? 'good' : line.startsWith('-') ? 'refactor' : line.startsWith('@@') ? 'watch' : '';
    diff.append(element('span', line, tone));
  }
  entry.append(renderDisclosure('查看 Diff', `diff:${file.path}`, diff, expanded));
  return entry;
}

function syncTurnHeader(turnHeader, conversationId, review, update, selectedTurnKey) {
  const [statusPill, sourceBadge, turnSelect] = turnHeader.children;
  const turnsSig = JSON.stringify([conversationId, review?.turns]);
  if (turnSelect.dataset.signature !== turnsSig) {
    turnSelect.replaceChildren(...(review?.turns || []).map(({ turnKey, turnIndex, fileCount, savedAt }) => new Option(
      savedAt ? `${turnIndex ? '第 ' + turnIndex + ' 轮' : '本地变化'} · ${new Date(savedAt).toLocaleString()}` :
      turnKey === 'workspace' ? `工作区 · ${fileCount} 文件` : turnKey === 'snapshot' ? '文件快照' : turnKey === 'recent' ? '最近提交' : fileCount ? `第 ${turnIndex} 轮 · ${fileCount} 文件` : `第 ${turnIndex} 轮`,
      turnKey,
    )));
    turnSelect.dataset.signature = turnsSig;
  }
  turnSelect.hidden = (review?.turns.length || 0) <= 1;
  turnSelect.disabled = !update;
  if (review && turnSelect.value !== (selectedTurnKey || review.turnKey)) {
    turnSelect.value = selectedTurnKey || review.turnKey;
  }
  turnHeader.hidden = !review;
  if (!review) return;
  statusPill.hidden = review.turnKey === 'snapshot';
  statusPill.textContent = review.statusLabel;
  statusPill.className = `pill ${review.status}`;
  sourceBadge.textContent = review.turnKey === 'snapshot' ? '文件快照' : review.sourceLabel;
  sourceBadge.className = 'pill muted';
}

function renderSummaryBody(turnBody, review, expanded, update) {
  if (update?.context) turnBody.append(element('p', update.context, 'muted'));
  const timestamp = review?.turns?.find(t => t.turnKey === review.turnKey)?.savedAt;
  if (timestamp) turnBody.append(element('p', '本地记录 · ' + new Date(timestamp).toLocaleString(), 'muted'));
  if (!review) {
    const message = update?.codex && !update.canAudit ? '未找到本地会话目录。请打开本地对话，或在 projects.json 中登记项目。' : '尚未检测到可展示的文件改动。';
    turnBody.append(element('p', update?.emptyMessage || message, 'muted'));
    return;
  }
  if (review.userPrompt) {
    const prompt = element('p', `诉求：${review.userPrompt}`, 'muted prompt');
    prompt.title = review.userPrompt;
    turnBody.append(prompt);
  }
  const snapshot = review.turnKey === 'snapshot';
  turnBody.append(element('strong', snapshot ? '当前源码体检' : review.headline));
  if (review.summary) turnBody.append(element('p', review.summary));

  const meters = element('div', null, 'meters');
  meters.append(renderMeter('复用与封装', review.cohesionScore), renderMeter('简洁与克制', review.restraintScore));
  const meta = element('div', null, 'row');
  meta.append(
    element('span', review.turnIndex === 0 ? '本地变化' : review.turnKey === 'recent' ? '仓库最近提交' : review.turnKey === 'workspace' ? `工作区 · ${review.fileCount} 个文件` : `第 ${review.turnIndex} 轮 · ${review.fileCount} 个文件`, 'muted'),
    element('span', `+${review.addedLines}`, 'good'),
    element('span', `-${review.removedLines}`, 'refactor'),
  );
  turnBody.append(meters);
  if (!snapshot) turnBody.append(meta);

  const c = review.coverage;
  if (c && (c.truncatedFiles || c.skippedUnreadableOrOversizeFiles || c.skippedNonCodeFiles)) {
    turnBody.append(element('p', `已加载 ${c.loadedFiles}/${c.totalFiles} 个文件，已分析代码 ${c.analyzedCodeFiles}/${c.candidateCodeFiles}，截断 ${c.truncatedFiles}，非代码 ${c.skippedNonCodeFiles}，不可读或过大 ${c.skippedUnreadableOrOversizeFiles}`, 'muted'));
  }
  if (!update?.codex && review.source === 'static') {
    turnBody.append(copyButton('复制深度解读指令', () =>
      `[VibeCraft:REVIEW_TURN] 请深度解读本会话第 ${review.turnIndex} 轮改动（turnKey="${review.turnKey}"），检查重复代码和过度设计，引用文件和行号，给出保持接口和行为不变的重构建议。`));
  }
  if (review.findings.length) {
    const count = review.totalFindings > review.findings.length
      ? `${review.findings.length} / 共 ${review.totalFindings}` : review.findings.length;
    const section = element('section', null, 'stack');
    const titleRow = element('div', null, 'row');
    titleRow.append(element('h4', `审查建议 · ${count}`));
    const prompts = review.findings.map(item => item.refactorPrompt).filter(Boolean);
    if (prompts.length > 1) {
      titleRow.append(copyButton('复制全部指令', () => prompts.map((p, idx) => `${idx + 1}. ${p}`).join('\n')));
    }
    section.append(titleRow, ...review.findings.map(renderFindingCard));
    turnBody.append(update?.codex && review.findings.length > 2
      ? renderDisclosure('展开审查建议 · ' + count, 'findings', section, expanded)
      : section);
  }

  const filesWrap = element('div', null, 'stack');
  filesWrap.append(...review.files.map(file => renderFileCard(file, expanded, update?.canAudit || !update?.codex, snapshot)));
  if (review.fileCount > review.files.length) {
    filesWrap.append(element('p', `总览显示前 ${review.files.length} 个文件`, 'muted'));
  }
  turnBody.append(renderDisclosure(`涉及文件 · ${review.fileCount}`, 'files', filesWrap, expanded, review.fileCount <= 6));

  if (review.highlights.length) {
    const list = element('ul');
    for (const { title, body } of review.highlights) {
      const entry = element('li');
      entry.append(element('strong', title));
      if (body) entry.append(element('p', body, 'muted'));
      list.append(entry);
    }
    const section = element('section');
    section.append(element('h4', '改动要点'), list);
    turnBody.append(section);
  }

  if (review.notes.length) {
    const notes = element('ul');
    notes.append(...review.notes.map(note => element('li', note)));
    turnBody.append(renderDisclosure('评分依据', 'scores', notes, expanded));
  }
}

function updateSummarySlot(card, summarySlot, conversationId, review, update, sameConversation, selectedTurnKey) {
  const turnHeader = summarySlot.querySelector('[data-role="turn-header"]');
  const turnBody = turnHeader.nextElementSibling;
  syncTurnHeader(turnHeader, conversationId, review, update, selectedTurnKey);

  const summarySig = JSON.stringify([conversationId, review, update?.canAudit, update?.context, update?.emptyMessage]);
  if (card.dataset.summarySignature === summarySig) return;
  const expanded = new Map();
  if (sameConversation && turnBody.dataset.turnKey === review?.turnKey) {
    for (const details of turnBody.querySelectorAll('details')) {
      expanded.set(details.dataset.section, details.open);
    }
  }
  turnBody.replaceChildren();
  turnBody.dataset.turnKey = review?.turnKey || '';
  renderSummaryBody(turnBody, review, expanded, update);
  card.dataset.summarySignature = summarySig;
}

function updateFooterSlot(card, updateSlot, update) {
  const updateSig = update && !update.hideUpdates ? JSON.stringify([update.codex, update.message, update.busy, update.tag]) : 'none';
  if (card.dataset.updateSignature === updateSig) return;
  updateSlot.replaceChildren();
  card.dataset.updateSignature = updateSig;
  if (!update || update.hideUpdates) return;

  const controls = element('div', null, 'update-row');
  const status = element('span', update.message || '', 'muted');
  status.setAttribute('role', 'status');
  function actionButton(label, request) {
    const node = element('button', label);
    node.type = 'button';
    node.disabled = Boolean(update.busy);
    node.addEventListener('click', event => {
      if (!event.isTrusted) return;
      if (request === 'install' && node.dataset.confirm !== 'yes') {
        node.dataset.confirm = 'yes';
        node.textContent = `确认安装 ${update.tag}`;
        status.textContent = update.codex ? '将更新本机 Codex 的 VibeCraft 运行时。' : '将更新本机已安装的 VibeCraft 插件。';
        return;
      }
      card.dataset.updateAction = request === 'install' ? `install:${update.tag}` : request;
      for (const control of controls.querySelectorAll('button')) control.disabled = true;
      status.textContent = request === 'install' ? '正在准备安装…' : '正在检查更新…';
    });
    return node;
  }
  controls.append(actionButton('检查更新', 'check'));
  if (update.tag) controls.append(actionButton(`安装 ${update.tag}`, 'install'));
  controls.append(status);
  updateSlot.append(controls);
}

function ensureConversationObserver() {
  if (globalThis.__vibecraftOverviewObserver) return;
  let lastPath = location.pathname;
  globalThis.__vibecraftOverviewObserver = new MutationObserver(() => {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    const mounted = document.querySelector('[data-vibecraft-overview]');
    if (mounted && mounted.dataset.conversationId !== currentConversationId()) {
      mounted.remove();
      globalThis.__vibecraftOverviewObserver?.disconnect();
      delete globalThis.__vibecraftOverviewObserver;
    }
  });
  globalThis.__vibecraftOverviewObserver.observe(document.body, { childList: true, subtree: true });
}

export function renderOverviewCard(conversationId, review, update) {
  const panel = update?.codex
    ? visibleCodexPanel()
    : document.querySelector('[data-testid="overview-panel"]');
  if (update?.codex && update.threadId !== undefined && localThreadId(panel) !== update.threadId) return { rendered: false };
  if (update?.codex && update.project) {
    const project = panel?.querySelector('header')?.closest('section')?.innerText.split('\n');
    if (!project?.some(line => line.split(' · ')[0] === update.project)) {
      document.querySelector('[data-vibecraft-overview]')?.remove();
      return { rendered: false };
    }
  }
  if (conversationId !== currentConversationId() || !panel || (!review && !update)) {
    document.querySelector('[data-vibecraft-overview]')?.remove();
    globalThis.__vibecraftOverviewObserver?.disconnect();
    delete globalThis.__vibecraftOverviewObserver;
    return { overview: Boolean(panel), rendered: false };
  }

  const old = document.querySelector('[data-vibecraft-overview]');
  if (update?.codex && old && old.dataset.threadId !== (update.threadId || '')) old.remove();
  const card = ensureOverviewCard(panel);
  if (update?.codex) card.dataset.threadId = update.threadId || '';
  const view = card.shadowRoot;
  ensureCardLayout(card, view);

  const sameConversation = card.dataset.conversationId === conversationId;
  const pending = {
    action: update ? card.dataset.updateAction : undefined,
    reviewRequest: update && sameConversation ? card.reviewRequest : undefined,
    selectedTurnKey: update && sameConversation ? card.selectedTurnKey : undefined,
    clearWorkspaceReview: Boolean(update && sameConversation && card.clearWorkspaceReview),
  };
  delete card.reviewRequest;
  delete card.selectedTurnKey;
  delete card.clearWorkspaceReview;
  delete card.dataset.updateAction;

  updateWorkspaceForm(card, view, view.querySelector('[data-slot="form"]'), conversationId, review, update, pending);
  updateSummarySlot(card, view.querySelector('[data-slot="summary"]'), conversationId, review, update, sameConversation, pending.selectedTurnKey);
  if (update?.codex) {
    const form = view.querySelector('[data-slot="form"]');
    const summary = view.querySelector('[data-slot="summary"]');
    if (form.nextElementSibling !== summary) {
      form.style.marginBottom = '10px';
      view.insertBefore(form, summary);
    }
  }
  const updateSlot = view.querySelector('[data-slot="updates"]');
  updateSlot.hidden = Boolean(update?.hideUpdates);
  updateFooterSlot(card, updateSlot, update);

  card.dataset.conversationId = conversationId;
  ensureConversationObserver();
  return { overview: true, rendered: true, conversationId, ...pending };
}

const SERIALIZED_HELPERS = [
  currentConversationId,
  visibleCodexPanel,
  localThreadId,
  element,
  cardStyles,
  copyTextToClipboard,
  copyButton,
  appendInline,
  renderMarkdown,
  findOverviewHost,
  ensureOverviewCard,
  ensureCardLayout,
  mountWorkspaceForm,
  updateWorkspaceForm,
  renderMeter,
  renderDisclosure,
  renderFindingCard,
  renderFileCard,
  syncTurnHeader,
  renderSummaryBody,
  updateSummarySlot,
  updateFooterSlot,
  ensureConversationObserver,
  renderOverviewCard,
].map(fn => fn.toString().replace(/^export\s+/, '')).join('\n');

export function buildOverviewExpression(conversationId, review, update) {
  const args = [conversationId, review, update].map(value => JSON.stringify(value)).join(',');
  return `(() => {\n${SERIALIZED_HELPERS}\nreturn renderOverviewCard(${args});\n})()`;
}
