import { realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { isPathInside } from './paths.mjs';
import { analyzeTurnCraft } from './craft-analyzer.mjs';

export function evaluateCrossTurnRecheck(previousTurn, currentTurn, { workspaceRoot = '', isLive = false } = {}) {
  const previous = previousTurn?.staticAnalysis?.findings?.filter(f => f.ruleId?.trim() && f.fingerprint?.trim());
  if (!previous?.length) return null;
  const root = workspaceRoot ? resolve(workspaceRoot) : '';
  const normalize = path => {
    const clean = String(path || '').trim().replaceAll('\\', '/');
    if (root && isPathInside(root, resolve(root, clean))) return relative(root, resolve(root, clean)).replaceAll('\\', '/');
    return clean.replace(/^\.\//, '');
  };
  const analysis = currentTurn.staticAnalysis;
  const matches = new Set([...(analysis?.findingFingerprints || []), ...(analysis?.findings || []).map(f => f.fingerprint)]);
  const files = new Map((currentTurn.files || []).map(f => [normalize(f.relPath || f.path), f]));
  const targets = new Map();
  const peerPairs = [];
  const checks = previous.map(finding => {
    const name = normalize(finding.file);
    const peer = finding.ruleId === 'dup-block' && finding.peerFile ? normalize(finding.peerFile) : '';
    const file = files.get(name);
    return { finding, name, file, peer: peer !== name ? peer : '' };
  });
  const resolvePeer = peer => {
    const other = files.get(peer);
    if (other?.action === 'delete') return null;
    if (typeof other?.sourceText === 'string') return { ...other, relPath: peer };
    if (isLive && root) {
      try {
        if (isPathInside(realpathSync(root), realpathSync(resolve(root, peer)))) return { relPath: peer };
      } catch { /* Missing peers leave the result unverified. */ }
    }
    return null;
  };
  for (const { finding, name, file, peer } of checks) {
    if (matches.has(finding.fingerprint) || !file || file.action === 'delete') continue;
    if (!(isLive && root) && typeof file.sourceText !== 'string') continue;
    if (peer) {
      const peerTarget = resolvePeer(peer);
      if (peerTarget) peerPairs.push([peerTarget, { ...file, relPath: name }]);
    } else {
      targets.set(name, { ...file, relPath: name });
    }
  }
  const full = new Set();
  const runFull = list => {
    if (!list.length) return;
    const scan = analyzeTurnCraft({ files: list, workspaceRoot: isLive ? root : '', recordedOnly: !isLive, fullFile: true });
    for (const fingerprint of scan.findingFingerprints || []) matches.add(fingerprint);
    for (const file of scan.fullSourceFiles || []) full.add(file);
  };
  runFull([...targets.values()]);
  // Scan cross-file duplicate pairs with peer first so attribution matches the original fingerprint.
  for (const pair of peerPairs) runFull(pair);
  const counts = { stillPresent: 0, notDetected: 0, unverified: 0 };
  const items = checks.map(({ finding, name, file, peer }) => {
    const summary = {
      fingerprint: finding.fingerprint, ruleId: finding.ruleId, title: finding.title,
      file: finding.file, lines: finding.lines || '', severity: finding.severity || 'low',
    };
    if (matches.has(finding.fingerprint)) {
      counts.stillPresent++;
      return { ...summary, status: 'still-present', label: '仍存在', reason: '再次检出相同指纹' };
    }
    const deleted = file?.action === 'delete';
    if (deleted || (file && full.has(name) && (!peer || full.has(peer)))) {
      counts.notDetected++;
      return { ...summary, status: 'not-detected', label: '本次未检出',
        reason: deleted ? '该文件本轮已删除' : '已对改动文件做全量静态复查，未再次检出' };
    }
    counts.unverified++;
    const reason = !file ? '本轮未改动该文件' : !isLive && typeof file.sourceText !== 'string'
      ? '历史轮次仅有局部补丁，无法全量复查' : '文件超限、不可读或缺少完整源码';
    return { ...summary, status: 'unverified', label: '无法确认', reason };
  });
  return { previousTurnKey: previousTurn.turnKey, previousTurnIndex: previousTurn.turnIndex, counts, items };
}
