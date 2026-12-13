export function groupFindingsByRule(findings = []) {
  const ranks = { high: 3, medium: 2, low: 1 };
  const groups = new Map();
  for (const item of findings) {
    const { ruleId = '', title = '', axis = '', severity = 'low' } = item;
    const key = ruleId ? 'rule:' + ruleId : 'title:' + axis + ':' + title;
    if (!groups.has(key)) groups.set(key, { key, ruleId, title, axis, severity, count: 0, items: [] });
    const group = groups.get(key);
    if (ranks[severity] > ranks[group.severity]) group.severity = severity;
    group.items.push(item);
    group.count++;
  }
  // Map insertion order and stable sort preserve the first appearance on ties.
  return [...groups.values()].sort((a, b) => ranks[b.severity] - ranks[a.severity]);
}
