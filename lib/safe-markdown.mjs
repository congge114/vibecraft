export function appendInline(node, text) {
  for (const [index, part] of text.split(/(`[^`]+`|\*\*[^*\n]+\*\*)/g).entries()) {
    if (!part) continue;
    const isMarked = index % 2 === 1;
    if (isMarked && part.startsWith('`') && part.endsWith('`')) {
      const mark = document.createElement('code');
      mark.textContent = part.slice(1, -1);
      node.append(mark);
    } else if (isMarked && part.startsWith('**') && part.endsWith('**')) {
      const mark = document.createElement('strong');
      mark.textContent = part.slice(2, -2);
      node.append(mark);
    } else {
      node.append(document.createTextNode(part));
    }
  }
}

export function renderMarkdown(container, message) {
  container.replaceChildren();
  let list = null;
  for (const line of message.split(/\r?\n/)) {
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)/);
    if (item) {
      const tag = /^\s*[-*+]/.test(line) ? 'ul' : 'ol';
      if (list?.localName !== tag) {
        list = document.createElement(tag);
        if (tag === 'ol') list.start = Number.parseInt(line.trim(), 10) || 1;
        container.append(list);
      }
      const row = document.createElement('li');
      appendInline(row, item[1]);
      list.append(row);
      continue;
    }
    list = null;
    if (!line.trim()) continue;
    const heading = line.match(/^\s*#{1,4}\s+(.+)/);
    const block = document.createElement(heading ? 'h4' : 'p');
    appendInline(block, heading?.[1] || line);
    container.append(block);
  }
}
