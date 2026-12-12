import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { isPathInside } from './paths.mjs';

const SOURCE_LIMIT = 256 * 1024;
const SHINGLE_SIZE = 5;
const severityRank = { high: 3, medium: 2, low: 1 };
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|cxx|h|hpp|cs|rb|php|vue|svelte|sh|bash|zsh|ps1)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function isAnalyzableCodeFile(name) {
  const value = String(name || '').trim().replace(/\\/g, '/');
  return CODE_EXT_RE.test(value) && !TEST_FILE_RE.test(value);
}

function runGitDiff(root, rel) {
  try {
    return execFileSync('git', ['diff', '--unified=3', '--no-ext-diff', '--no-textconv', '--', rel], {
      cwd: root, timeout: 1500, maxBuffer: 512 * 1024, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
    });
  } catch {
    return '';
  }
}

function locateSnippetLines(source, replacements, added) {
  if (!source || !replacements.length) return;
  const normalizedSource = source.replace(/\r\n/g, '\n');
  for (const raw of replacements) {
    const needle = raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (!needle.trim()) continue;
    let from = 0;
    let hits = 0;
    while (hits < 4) {
      const idx = normalizedSource.indexOf(needle, from);
      if (idx < 0) break;
      const startLine = normalizedSource.slice(0, idx).split('\n').length;
      const count = needle.split('\n').length;
      for (let ln = startLine; ln < startLine + count; ln += 1) added.add(ln);
      from = idx + needle.length;
      hits += 1;
    }
  }
}

function parseHunkLines(text, added, diffLines, addedText) {
  let lineNumber = 0;
  let inHunk = false;
  for (const line of text.split('\n')) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) {
      if (diffLines.length) diffLines.push('');
      lineNumber = Number(hunk[1]);
      inHunk = true;
    } else if (line.startsWith('+') && (inHunk || !line.startsWith('+++ '))) {
      diffLines.push(line.slice(1));
      addedText.push(line.slice(1));
      if (inHunk) added.add(lineNumber++);
    } else if (inHunk && line.startsWith(' ')) {
      diffLines.push(line.slice(1));
      lineNumber += 1;
    }
  }
}

function prepareFile(file, root, preferRecordedDiff) {
  const name = file.relPath || file.path || '';
  const path = name && resolve(root || '.', file.path || name);
  const rel = root && path && isPathInside(root, path) ? relative(root, path) : '';
  const recordedDiff = file.diffText || file.diffPreview || '';
  const snippets = Array.isArray(file.snippets) ? file.snippets : [];
  const replacements = snippets
    .map(snippet => typeof snippet === 'string' ? snippet : snippet?.replacementSnippet ?? snippet?.replacement ?? '')
    .filter(Boolean);
  const hasRecordedEdit = Boolean(recordedDiff.trim() || snippets.length);
  let gitDiff = rel && !(preferRecordedDiff && hasRecordedEdit) ? runGitDiff(root, rel) : '';

  let source;
  try {
    if (path && (!root || (rel && isPathInside(realpathSync(root), realpathSync(path))))) {
      const stat = statSync(path);
      if (stat.isFile() && stat.size <= SOURCE_LIMIT) source = readFileSync(path, 'utf8');
    }
  } catch { /* A file may be deleted or inaccessible. */ }

  const diffPreview = gitDiff || recordedDiff;
  const added = new Set();
  const diffLines = [];
  const addedText = [];
  parseHunkLines(diffPreview, added, diffLines, addedText);
  if (!added.size && source !== undefined) locateSnippetLines(source, replacements, added);
  if (!added.size && rel && !gitDiff && (addedText.length || replacements.length)) {
    gitDiff = runGitDiff(root, rel);
    if (gitDiff) parseHunkLines(gitDiff, added, [], []);
  }
  const hasAddedContent = added.size > 0 || addedText.some(line => line.trim()) || replacements.some(text => text.trim());
  const changedText = new Set(
    [...replacements.flatMap(text => text.split('\n')), ...addedText]
      .map(line => line.trim())
      .filter(line => line.length >= 6 && !/^[{}()[\];,]+$/.test(line) && line !== 'return;'),
  );
  return {
    name, action: file.action || 'edit', diffPreview, added, changedText, hasAddedContent, hasSource: source !== undefined,
    sections: source !== undefined ? [source] : replacements.length ? replacements : [diffLines.join('\n')],
  };
}

function canStartRegex(content) {
  const trimmed = content.trimEnd();
  if (!trimmed) return true;
  if (/[(=:[,!&|?;>{]$/.test(trimmed)) return true;
  return /\b(?:return|case|throw|yield|await|typeof|void|delete|in|of|new)$/.test(trimmed);
}

function consumeRegex(line, start) {
  let inClass = false;
  for (let j = start + 1; j < line.length; j += 1) {
    const ch = line[j];
    if (ch === '\\' && j + 1 < line.length) { j += 1; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']' && inClass) { inClass = false; continue; }
    if (ch === '/' && !inClass) {
      let end = j;
      while (end + 1 < line.length && /[a-z]/i.test(line[end + 1])) end += 1;
      return end;
    }
  }
  return -1;
}

function stripComments(lines) {
  let block = false;
  return lines.map(line => {
    let quote = '';
    let content = '';
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      const pair = line.slice(i, i + 2);
      if (block) {
        if (pair === '*/') { block = false; i += 1; }
      } else if (quote) {
        content += char;
        if (char === '\\' && i + 1 < line.length) content += line[++i];
        else if (char === quote) quote = '';
      } else if (pair === '/*') {
        block = true;
        i += 1;
      } else if (pair === '//' || (char === '#' && /^\s*$/.test(content))) {
        break;
      } else if (char === '/' && canStartRegex(content)) {
        const end = consumeRegex(line, i);
        if (end > i) {
          content += line.slice(i, end + 1);
          i = end;
        } else {
          content += char;
        }
      } else {
        if (/['"`]/.test(char)) quote = char;
        content += char;
      }
    }
    return content;
  });
}

const literals = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

function stripLiterals(line) {
  // A slash after an expression is division. A slash starting an operand can open a regex.
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(?:^|(?<=[(=:[,!&|?;>])|(?<=\breturn))\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*/g;
  return line.replace(tokens, match => ' '.repeat(match.length));
}

function shingleLine(line) {
  return line.replace(literals, '§').replace(/\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)\b/gi, '§').replace(/\s+/g, '');
}

function parenBalance(line) {
  const structural = stripLiterals(line);
  return (structural.match(/\(/g)?.length || 0) - (structural.match(/\)/g)?.length || 0);
}

function functionSignature(line) {
  const named = line.match(/^[^()]*?\b(function|def|func|fn)\s*(?:\([^()]*\)\s*(?=[\w$]+\s*\())?\*?\s*([\w$]*)\s*\(/);
  const arrow = !named && line.match(/^[^()]*?\b([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?\(/);
  const method = !named && !arrow && line.match(/^\s*(?:(?:public|private|protected|static|async|override)\s+)*([\w$]+)\s*\(/);
  const prefix = named || arrow || method;
  if (!prefix || method && /^(if|for|while|switch|catch|with)$/.test(method[1])) return null;
  const start = prefix[0].length;
  const structural = stripLiterals(line);
  let depth = 1;
  for (let end = start; end < line.length; end += 1) {
    if (structural[end] === '(') depth += 1;
    if (structural[end] !== ')' || --depth !== 0) continue;
    const tail = line.slice(end + 1);
    if (arrow && !/^\s*(?::[^=]+)?=>/.test(tail)) return null;
    if (method && !/^\s*(?::[^{}]+)?\{/.test(tail)) return null;
    return { name: named ? named[2] || '匿名函数' : prefix[1], params: line.slice(start, end), python: named?.[1] === 'def', tail };
  }
  return null;
}

function functionBody(lines, index, endOfSignature, signature) {
  const { tail, python } = signature;
  if (python) {
    const indent = lines[index].match(/^\s*/)[0].length;
    let end = endOfSignature;
    let nesting = 0;
    const levels = [];
    for (let i = endOfSignature + 1; i < lines.length; i += 1) {
      if (!lines[i].trim()) continue;
      const level = lines[i].match(/^\s*/)[0].length;
      if (level <= indent) break;
      while (levels.length && levels.at(-1) > level) levels.pop();
      if (levels.at(-1) !== level) levels.push(level);
      nesting = Math.max(nesting, levels.length - 1);
      end = i;
    }
    return { end, nesting, body: lines.slice(endOfSignature + 1, end + 1).join('\n') };
  }
  const expression = tail.match(/=>\s*([^\s{].*)/);
  if (expression) return { end: endOfSignature, nesting: 0, body: expression[1] };
  const brace = tail.indexOf('{');
  if (brace < 0) return { end: endOfSignature, nesting: 0, body: '' };
  const blocks = [false];
  let controlDepth = 0;
  let preceding = '';
  let nesting = 0;
  const body = [];
  for (let i = endOfSignature; i < lines.length; i += 1) {
    const part = i === endOfSignature ? tail.slice(brace + 1) : lines[i];
    const structural = stripLiterals(part);
    for (let column = 0; column < structural.length; column += 1) {
      if (structural[column] === '{') {
        const prefix = structural.slice(0, column).trimEnd() || preceding;
        const control = !/(?:[=:(,\[]|\breturn|=>)$/.test(prefix);
        blocks.push(control);
        if (control) nesting = Math.max(nesting, ++controlDepth);
      }
      if (structural[column] !== '}') continue;
      if (blocks.pop()) controlDepth -= 1;
      if (!blocks.length) {
        body.push(part.slice(0, column));
        return { end: i, nesting, body: body.join('\n') };
      }
    }
    preceding = structural.trimEnd() || preceding;
    body.push(part);
  }
  return { end: endOfSignature, nesting: 0, body: '' };
}

function changed(file, lines, start, end) {
  if (!file.hasSource || file.action === 'create') return true;
  if (file.added.size > 0) {
    for (let i = start; i <= end; i += 1) {
      if (file.added.has(i + 1)) return true;
    }
    return false;
  }
  if (!file.hasAddedContent) return false;
  for (let i = start; i <= end; i += 1) {
    if (file.changedText.has(lines[i].trim())) return true;
  }
  return false;
}

export function analyzeTurnCraft({ files = [], workspaceRoot = '', preferRecordedDiff = false } = {}) {
  let root = '';
  try { if (workspaceRoot && statSync(workspaceRoot).isDirectory()) root = resolve(workspaceRoot); } catch { /* No git working directory. */ }
  const findings = [];
  const seen = new Map();
  const declarations = [];
  const dupRanges = new Map();
  const add = (axis, severity, title, file, start, end, explanation, suggestion) => {
    if (axis === 'duplication' && title === '重复代码块') {
      const prevRanges = dupRanges.get(file) || [];
      if (prevRanges.some(([s, e]) => start <= e + 2 && end >= s - 2)) return;
      prevRanges.push([start, end]);
      dupRanges.set(file, prevRanges);
    }
    const lines = start === end ? String(start) : `${start}-${end}`;
    findings.push({ id: `static-${findings.length + 1}`, axis, severity, title, file, lines, explanation, suggestion, refactorPrompt: `检查 ${file} 第 ${lines} 行。${suggestion}`, source: 'static' });
  };
  const enrichedFiles = files.map(file => {
    const prepared = prepareFile(file, root, preferRecordedDiff);
    if (!isAnalyzableCodeFile(prepared.name)) {
      return { ...file, diffPreview: prepared.diffPreview, diffText: prepared.diffPreview };
    }
    for (const source of prepared.sections) {
      const sourceLines = source.split(/\r?\n/);
      const lines = stripComments(sourceLines);
      const normalized = lines
        .map((line, i) => ({ text: /^\s*(?:import\b(?!\s*\()|export\b.*\bfrom\s*['"])/.test(line) ? '' : shingleLine(line), line: i + 1 }))
        .filter(row => row.text && row.text.length >= 6 && !/^[{}()[\];,:§]+$/.test(row.text));
      const section = {};
      for (let i = 0; i <= normalized.length - SHINGLE_SIZE; i += 1) {
        const key = normalized.slice(i, i + SHINGLE_SIZE).map(row => row.text).join('\n');
        const previous = seen.get(key);
        const start = normalized[i].line;
        const end = normalized[i + SHINGLE_SIZE - 1].line;
        const edited = normalized.slice(i, i + SHINGLE_SIZE).some(row => changed(prepared, sourceLines, row.line - 1, row.line - 1));
        if (previous && (edited || previous.edited) && (previous.section !== section || i - previous.index >= SHINGLE_SIZE)) {
          add('duplication', 'medium', '重复代码块', prepared.name, start, end, `与 ${previous.file} 第 ${previous.line} 行起的代码结构重复。`, '核对两处是否承担同一职责，再合并相同的实现。');
        }
        if (!previous || (edited && !previous.edited)) {
          seen.set(key, { section, index: i, line: start, file: prepared.name, edited });
        }
      }
      for (let i = 0; i < lines.length; i += 1) {
        const declLine = lines[i].replace(literals, '""');
        const declaration = declLine.match(/\b(abstract\s+)?(class|interface)\s+([\w$]+)(?:\s+(?:extends|implements)\s+([\w$]+))?/);
        if (declaration) declarations.push({ declaration, file: prepared, line: i + 1, changed: changed(prepared, sourceLines, i, i) });
        if (!lines[i].includes('(')) continue;
        let endOfSignature = i;
        let signatureLine = lines[i];
        let balance = parenBalance(signatureLine);
        while (balance > 0 && endOfSignature < Math.min(i + 15, lines.length - 1)) {
          const continuation = lines[++endOfSignature].trim();
          balance += parenBalance(continuation);
          signatureLine += ' ' + continuation;
        }
        const signature = functionSignature(signatureLine);
        if (!signature) continue;
        const { end, nesting, body } = functionBody(lines, i, endOfSignature, signature);
        if (!changed(prepared, sourceLines, i, end)) continue;
        const length = end - i + 1;
        if (length > 75 || nesting >= 5) {
          add('duplication', length > 120 || nesting >= 6 ? 'high' : 'medium', '函数过长或嵌套过深', prepared.name, i + 1, end + 1, `函数 ${signature.name} 共 ${length} 行，内部嵌套 ${nesting} 层。`, '用提前返回减少嵌套，并沿独立职责拆分较长的逻辑。');
        }
        const isArrowAlias = /=>/.test(signature.tail) && !/^\s*export\b/.test(lines[i]);
        const bodyLines = body.split('\n').map(line => line.trim()).filter(Boolean);
        const forwarded = stripLiterals(bodyLines.join(' ')).match(/^(?:return\s+)?(?:await\s+)?([\w$.]+)\s*\([^();{}]*\)\s*;?$/);
        if (!isArrowAlias && bodyLines.length >= 1 && bodyLines.length <= 3 && forwarded && forwarded[1] !== signature.name) {
          add('overengineering', 'low', '仅转发调用的包装函数', prepared.name, i + 1, end + 1, `函数 ${signature.name} 的函数体只转发调用。`, '核对这一层是否承担接口兼容或其他独立职责，可将单纯转发改为直接调用。');
        }
        const flags = signature.params.split(',').filter(param => /:\s*(?:boolean|bool)\b|=\s*(?:true|false)\b/i.test(param));
        if (flags.length >= 3) {
          add('overengineering', 'medium', '函数签名包含多个布尔参数', prepared.name, i + 1, endOfSignature + 1, `函数 ${signature.name} 接收 ${flags.length} 个布尔参数，调用方需要判断各组合的含义。`, '按真实调用场景拆分入口，或用有明确语义的模式值表达互斥分支。');
        }
      }
    }
    return { ...file, diffPreview: prepared.diffPreview, diffText: prepared.diffPreview };
  });
  for (const { declaration, file, line, changed: edited } of declarations) {
    const name = declaration[3];
    if (!edited || !/^(?:Abstract|Base)[A-Z_]|(?:Factory|Strategy|Registry|Provider|Adapter|Manager)$/.test(name)) continue;
    const siblings = new Set(declarations.filter(({ declaration: other }) => other[2] === 'class' && !other[1] && other[4] === name && other[3] !== name).map(({ declaration: other }) => other[3]));
    if (siblings.size > 1) continue;
    add('overengineering', 'medium', '抽象层缺少多个具体实现', file.name, line, line, `在本次分析的代码中，${name} 有 ${siblings.size} 个可见的具体实现。`, '核对实际扩展点，只有一条实现路径时考虑合并抽象与实现。');
  }
  findings.sort((a, b) => severityRank[b.severity] - severityRank[a.severity]);
  const topFindings = findings.slice(0, 12);
  const codeFileCount = Math.max(1, files.filter(f => isAnalyzableCodeFile(f.relPath || f.path)).length);
  const scale = codeFileCount > 4 ? Math.sqrt(4 / codeFileCount) : 1;
  const penalty = { high: 20, medium: 10, low: 4 };
  const score = axis => Math.max(10, Math.round(100 - topFindings.filter(finding => finding.axis === axis).reduce((sum, finding) => sum + penalty[finding.severity], 0) * scale));
  const cohesionScore = topFindings.some(f => f.axis === 'duplication') ? score('duplication') : 100;
  const restraintScore = topFindings.some(f => f.axis === 'overengineering') ? score('overengineering') : 100;
  return {
    status: findings.some(finding => finding.severity === 'high') || Math.min(cohesionScore, restraintScore) < 60 ? 'refactor' : findings.length ? 'watch' : 'good',
    cohesionScore, restraintScore,
    cohesionNote: cohesionScore === 100 ? '未发现明显的重复、过长函数或深层嵌套。' : '检查重复代码与函数长度、嵌套层级。',
    restraintNote: restraintScore === 100 ? '未发现明显的多余抽象或参数开关。' : '检查抽象层、转发函数和布尔参数的实际用途。',
    findings: topFindings, enrichedFiles,
  };
}
