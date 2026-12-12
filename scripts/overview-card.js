// Runs in the Antigravity renderer. Keep the payload as plain text in the DOM.
export function renderOverviewCard(conversationId, review, update) {
  const selector = '[data-vibecraft-overview]';
  const currentId = () => location.pathname.split('/')[1] === 'c' ? location.pathname.split('/')[2] : '';
  const panel = document.querySelector('[data-testid="overview-panel"]');
  let card = document.querySelector(selector);
  if (conversationId !== currentId() || !panel || (!review && !update)) {
    card?.remove();
    globalThis.__vibecraftOverviewObserver?.disconnect();
    delete globalThis.__vibecraftOverviewObserver;
    return { overview: Boolean(panel), rendered: false };
  }

  const row = panel.querySelector('[data-testid^="overview-panel-row-"]');
  let host = panel;
  for (let node = row?.parentElement; node && node !== panel; node = node.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) {
      host = node;
      break;
    }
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
      // Display below the native and PowerTools sections without moving their DOM nodes.
      order: '1',
    });
  }
  // PowerTools reorders its progress, quota and worker roots. Mount only when
  // the native container changes so we never contest that ordering.
  if (card.parentElement !== host) host.append(card);
  if (!card.shadowRoot) {
    card.replaceChildren();
    delete card.dataset.signature;
    card.attachShadow({ mode: 'open' });
  }
  const view = card.shadowRoot;

  const action = update ? card.dataset.updateAction : undefined;
  const reviewRequest = update && card.dataset.conversationId === conversationId ? card.reviewRequest : undefined;
  delete card.reviewRequest;
  delete card.dataset.updateAction;

  // Initialize persistent Shadow DOM slots once so polling updates never destroy focused inputs or IME state.
  if (!view.querySelector('[data-slot="summary"]')) {
    const styles = document.createElement('style');
    styles.textContent = [
      ':host { color-scheme: light dark; }',
      'button, select, input { font: inherit; color: inherit; box-sizing: border-box; }',
      'select, input { width: 100%; border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 5px; padding: 4px 7px; background: color-mix(in srgb, currentColor 5%, transparent); }',
      'option { background: Canvas; color: CanvasText; }',
      'button { cursor: pointer; border: 1px solid color-mix(in srgb, currentColor 32%, transparent); border-radius: 5px; padding: 4px 8px; background: transparent; font-size: 12px; }',
      'button:hover:not(:disabled) { background: color-mix(in srgb, currentColor 10%, transparent); }',
      'button:disabled { cursor: default; opacity: .55; }',
    ].join('\n');
    const title = document.createElement('h3');
    title.textContent = 'VibeCraft 改动解释';
    title.style.cssText = 'margin:0 0 6px;font-size:13px;font-weight:600';
    const formSlot = document.createElement('div');
    formSlot.dataset.slot = 'form';
    const summarySlot = document.createElement('div');
    summarySlot.dataset.slot = 'summary';
    const updateSlot = document.createElement('div');
    updateSlot.dataset.slot = 'updates';
    view.replaceChildren(styles, title, formSlot, summarySlot, updateSlot);
  }

  const formSlot = view.querySelector('[data-slot="form"]');
  const summarySlot = view.querySelector('[data-slot="summary"]');
  const updateSlot = view.querySelector('[data-slot="updates"]');

  function paragraph(text, style) {
    const node = document.createElement('p');
    node.textContent = text;
    node.style.cssText = style;
    return node;
  }

  // 1. Workspace review form: mount once per conversationId; update busy/output in place.
  if (!update) {
    formSlot.replaceChildren();
    delete card.dataset.formConversationId;
  } else {
    if (card.dataset.formConversationId !== conversationId || !formSlot.firstElementChild) {
      const form = document.createElement('form');
      form.style.cssText = 'display:grid;gap:6px;margin:8px 0 10px;font-size:12px';
      const mode = document.createElement('select');
      mode.setAttribute('aria-label', '审查范围');
      for (const [value, label] of [['all', '整个项目'], ['file', '指定文件'], ['business', '按业务描述']]) {
        mode.add(new Option(label, value));
      }
      const input = document.createElement('input');
      input.maxLength = 2000;
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.dataset.role = 'review-submit';
      const output = document.createElement('div');
      output.dataset.role = 'review-output';
      output.style.cssText = 'white-space:pre-wrap;max-height:45vh;overflow:auto;line-height:1.5';
      output.setAttribute('role', 'status');
      const draft = card.dataset.conversationId === conversationId && card.reviewDraft || {};
      mode.value = draft.mode || 'all';
      function selectMode() {
        draft.mode = mode.value;
        input.hidden = mode.value === 'all';
        input.required = !input.hidden;
        input.placeholder = mode.value === 'file' ? '文件相对路径，如 src/login.ts' : '例如，订单取消后如何退款？';
        input.setAttribute('aria-label', input.placeholder);
        input.value = draft[mode.value] || '';
        submit.textContent = { all: '审查整个项目', file: '审查这个文件', business: '解释业务代码' }[mode.value];
        card.reviewDraft = draft;
      }
      mode.onchange = selectMode;
      input.oninput = () => { draft[mode.value] = input.value; };
      selectMode();
      form.onsubmit = event => {
        event.preventDefault();
        if (!event.isTrusted || submit.disabled || conversationId !== currentId()) return;
        card.reviewRequest = { mode: mode.value, text: input.value.trim() };
        submit.disabled = true;
        output.textContent = '正在提交…';
      };
      form.append(mode, input, submit, output);
      formSlot.replaceChildren(form);
      card.dataset.formConversationId = conversationId;
    }
    const submitBtn = formSlot.querySelector('[data-role="review-submit"]');
    const outputBox = formSlot.querySelector('[data-role="review-output"]');
    const wsState = update.workspace;
    if (submitBtn && !card.reviewRequest) {
      submitBtn.disabled = Boolean(wsState?.busy);
    }
    if (outputBox && !card.reviewRequest) {
      const nextMsg = wsState?.message || '';
      if (outputBox.textContent !== nextMsg) outputBox.textContent = nextMsg;
    }
  }

  // 2. Turn summary slot: re-render only when conversationId or review changes.
  const summarySig = JSON.stringify([conversationId, review]);
  if (card.dataset.summarySignature !== summarySig) {
    const expanded = new Map(Array.from(summarySlot.querySelectorAll('details'), element => [element.dataset.section, element.open]));
    function section(label, items, { count = items.length, open = true } = {}) {
      if (!items.length) return null;
      const group = document.createElement('details');
      group.dataset.section = label;
      group.open = expanded.get(label) ?? open;
      group.style.marginTop = '9px';
      const heading = document.createElement('summary');
      heading.textContent = `${label} · ${count}`;
      heading.style.cssText = 'cursor:pointer;font-size:12px;font-weight:600';
      const list = document.createElement('ul');
      list.style.cssText = 'margin:5px 0 0;padding-inline-start:16px;font-size:12px';
      for (const { title, body } of items) {
        const item = document.createElement('li');
        item.style.marginBottom = '5px';
        item.append(document.createTextNode(title));
        if (body) item.append(paragraph(body, 'margin:2px 0 0;opacity:.78;white-space:pre-line'));
        list.append(item);
      }
      if (count > items.length) list.append(paragraph(`总览显示前 ${items.length} 个文件`, 'margin:4px 0;opacity:.75'));
      group.append(heading, list);
      return group;
    }

    summarySlot.replaceChildren();
    if (review) {
      summarySlot.append(
        paragraph(review.headline, 'margin:0 0 5px;font-size:13px'),
        paragraph(review.scores, 'margin:0 0 5px;font-size:12px;opacity:.85'),
        paragraph(review.details, 'margin:0;font-size:12px;opacity:.75'),
      );
      if (review.summary) summarySlot.append(paragraph(review.summary, 'margin:8px 0 0;font-size:12px;line-height:1.5'));
      const groups = [
        section('改动要点', review.highlights),
        section('审查建议', review.findings),
        section('涉及文件', review.files, { count: review.fileCount, open: review.fileCount <= 6 }),
        section('评分依据', review.notes.map(title => ({ title })), { open: false }),
      ];
      summarySlot.append(...groups.filter(Boolean));
    } else {
      summarySlot.append(paragraph('本会话暂无代码改动。', 'margin:0;font-size:12px;opacity:.75'));
    }
    card.dataset.summarySignature = summarySig;
  }

  // 3. Bottom update controls slot: re-render only when update status changes.
  const updateSig = update ? JSON.stringify([update.message, update.busy, update.tag]) : 'none';
  if (card.dataset.updateSignature !== updateSig) {
    updateSlot.replaceChildren();
    if (update) {
      const controls = document.createElement('div');
      controls.style.cssText = 'margin-top:10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap';
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.style.cssText = 'font-size:12px;opacity:.8';
      status.textContent = update.message;
      function button(label, request) {
        const node = document.createElement('button');
        node.type = 'button';
        node.textContent = label;
        node.disabled = update.busy;
        node.addEventListener('click', event => {
          if (!event.isTrusted) return;
          if (request === 'install' && node.dataset.confirm !== 'yes') {
            node.dataset.confirm = 'yes';
            node.textContent = `确认安装 ${update.tag}`;
            status.textContent = '将更新本机已安装的 VibeCraft 插件。';
            return;
          }
          card.dataset.updateAction = request === 'install' ? `install:${update.tag}` : request;
          for (const control of controls.querySelectorAll('button')) control.disabled = true;
          status.textContent = request === 'install' ? '正在准备安装…' : '正在检查更新…';
        });
        return node;
      }
      controls.append(button('检查更新', 'check'));
      if (update.tag) controls.append(button(`安装 ${update.tag}`, 'install'));
      controls.append(status);
      updateSlot.append(controls);
    }
    card.dataset.updateSignature = updateSig;
  }

  card.dataset.conversationId = conversationId;

  // The app can change conversations before the next local refresh.
  if (!globalThis.__vibecraftOverviewObserver) {
    globalThis.__vibecraftOverviewObserver = new MutationObserver(() => {
      const mounted = document.querySelector(selector);
      if (mounted && mounted.dataset.conversationId !== currentId()) mounted.remove();
    });
    globalThis.__vibecraftOverviewObserver.observe(document.body, { childList: true, subtree: true });
  }
  return { overview: true, rendered: true, action, conversationId, reviewRequest };
}
