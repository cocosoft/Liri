/**
 * Markdown 结构解析（doc_generate / officecli / PDF / 原生生成器共用）。
 *
 * 覆盖：标题、段落、引用、无序/有序列表、GFM 表格、独立图片行、分隔线、
 * 围栏代码块、mermaid 流程图、行内/块级 LaTeX 公式。
 */

export interface MarkdownImage {
  alt: string;
  src: string;
}

export type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; rows: string[][] }
  | { type: 'image'; image: MarkdownImage }
  | { type: 'hr' }
  | { type: 'code'; language: string; text: string }
  | { type: 'mermaid'; text: string }
  | { type: 'math'; text: string };

export interface SheetRow {
  cells: string[];
  bold: boolean;
}

export interface PptxCodeBlock {
  language: string;
  text: string;
}

export interface MarkdownSlide {
  title: string;
  lines: string[];
  tables: string[][][];
  images: MarkdownImage[];
  codeBlocks: PptxCodeBlock[];
  /** mermaid 流程图源码（逐块渲染为图形） */
  diagrams: string[];
  /** 块级公式（LaTeX 源码） */
  equations: string[];
}

export interface InlineMathFormula {
  token: string;
  formula: string;
}

export interface ExtractedInlineMath {
  text: string;
  formulas: InlineMathFormula[];
}

// ─── 行内 LaTeX → 可读 Unicode（无 OMML/KaTeX 时的渲染回退） ─────────────

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  omicron: 'ο',
  pi: 'π',
  varpi: 'ϖ',
  rho: 'ρ',
  varrho: 'ϱ',
  sigma: 'σ',
  varsigma: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  times: '×',
  cdot: '·',
  cdots: '⋯',
  ldots: '…',
  dots: '…',
  pm: '±',
  mp: '∓',
  div: '÷',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  simeq: '≃',
  propto: '∝',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  uparrow: '↑',
  downarrow: '↓',
  mapsto: '↦',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  supset: '⊃',
  subseteq: '⊆',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  neg: '¬',
  land: '∧',
  lor: '∨',
  oplus: '⊕',
  otimes: '⊗',
  odot: '⊙',
  circ: '∘',
  bullet: '•',
  star: '⋆',
  angle: '∠',
  perp: '⊥',
  parallel: '∥',
  triangle: '△',
  degree: '°',
  prime: '′',
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  cot: 'cot',
  sec: 'sec',
  csc: 'csc',
  log: 'log',
  ln: 'ln',
  exp: 'exp',
  lim: 'lim',
  max: 'max',
  min: 'min',
  det: 'det',
  mod: 'mod',
  gcd: 'gcd',
  langle: '⟨',
  rangle: '⟩',
  lfloor: '⌊',
  rfloor: '⌋',
  lceil: '⌈',
  rceil: '⌉',
  lvert: '|',
  rvert: '|',
  vert: '|',
  lVert: '‖',
  rVert: '‖',
  Vert: '‖',
};

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  o: 'ₒ',
  x: 'ₓ',
  h: 'ₕ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  p: 'ₚ',
  s: 'ₛ',
  t: 'ₜ',
  i: 'ᵢ',
  r: 'ᵣ',
  u: 'ᵤ',
  v: 'ᵥ',
  j: 'ⱼ',
};

/** 读取 `{...}` 分组内容（返回内容与 `}` 后的下标）；非分组时读取单个 token。 */
function readLatexArg(
  source: string,
  start: number
): { content: string; next: number } {
  let i = start;
  while (i < source.length && /\s/.test(source[i]!)) i++;
  if (source[i] === '{') {
    let depth = 1;
    let j = i + 1;
    while (j < source.length && depth > 0) {
      const ch = source[j]!;
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    return { content: source.slice(i + 1, j - 1), next: j };
  }
  if (source[i] === '\\') {
    const m = source.slice(i).match(/^\\([A-Za-z]+|.)/);
    if (m) return { content: m[0], next: i + m[0].length };
  }
  if (i < source.length) return { content: source[i]!, next: i + 1 };
  return { content: '', next: i };
}

function mapScriptChars(
  input: string,
  map: Record<string, string>
): string | null {
  let out = '';
  for (const ch of input.replace(/\s+/g, '')) {
    const mapped = map[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out || null;
}

/** LaTeX 子集 → 可读 Unicode（用于 PDF / 原生回退 / 内联公式降级）。 */
export function latexToUnicode(source: string): string {
  const src = source.replace(/\r?\n/g, ' ').trim();
  let out = '';
  let i = 0;

  const convert = (text: string): string => {
    let result = '';
    let p = 0;
    while (p < text.length) {
      const ch = text[p]!;
      if (ch === '\\') {
        const next = text[p + 1];
        if (next === undefined) {
          p++;
          continue;
        }
        if (!/[A-Za-z]/.test(next)) {
          if (next === '\\') {
            result += ' ';
          } else if (
            next === ',' ||
            next === ';' ||
            next === ':' ||
            next === '!'
          ) {
            result += ' ';
          } else if (next === ' ') {
            result += ' ';
          } else if (
            next === '{' ||
            next === '}' ||
            next === '%' ||
            next === '&' ||
            next === '_' ||
            next === '$' ||
            next === '#'
          ) {
            result += next;
          } else {
            result += next;
          }
          p += 2;
          continue;
        }
        const nameMatch = text.slice(p + 1).match(/^[A-Za-z]+/);
        const name = nameMatch?.[0] ?? '';
        let nextPos = p + 1 + name.length;
        if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
          const a = readLatexArg(text, nextPos);
          const b = readLatexArg(text, a.next);
          const numerator = convert(a.content).trim();
          const denominator = convert(b.content).trim();
          result += `(${numerator})/(${denominator})`;
          p = b.next;
          continue;
        }
        if (name === 'sqrt') {
          let argStart = nextPos;
          let rootIndex = '';
          if (text[argStart] === '[') {
            const close = text.indexOf(']', argStart);
            if (close !== -1) {
              rootIndex = convert(text.slice(argStart + 1, close));
              argStart = close + 1;
            }
          }
          const a = readLatexArg(text, argStart);
          result += `${rootIndex}√(${convert(a.content).trim()})`;
          p = a.next;
          continue;
        }
        if (
          name === 'text' ||
          name === 'mathrm' ||
          name === 'operatorname' ||
          name === 'mathbf' ||
          name === 'mathit' ||
          name === 'mathcal' ||
          name === 'mathbb' ||
          name === 'boldsymbol'
        ) {
          const a = readLatexArg(text, nextPos);
          result +=
            name === 'text' || name === 'mathrm' || name === 'operatorname'
              ? a.content
              : convert(a.content);
          p = a.next;
          continue;
        }
        if (name === 'left' || name === 'right') {
          nextPos = p + 1 + name.length;
          while (nextPos < text.length && text[nextPos] === ' ') nextPos++;
          if (text[nextPos] === '\\') {
            const delimMatch = text.slice(nextPos + 1).match(/^[A-Za-z]+|^./);
            const delimName = delimMatch?.[0] ?? '';
            if (delimName === 'langle' || delimName === 'rangle') {
              result += delimName === 'langle' ? '⟨' : '⟩';
            } else if (
              delimName === 'lvert' ||
              delimName === 'rvert' ||
              delimName === 'vert'
            ) {
              result += '|';
            } else if (
              delimName === 'lVert' ||
              delimName === 'rVert' ||
              delimName === 'Vert'
            ) {
              result += '‖';
            } else {
              result += LATEX_SYMBOLS[delimName] ?? '';
            }
            p = nextPos + 1 + delimName.length;
            continue;
          }
          if (text[nextPos] === '.') {
            p = nextPos + 1;
            continue;
          }
          result += text[nextPos] ?? '';
          p = nextPos + 1;
          continue;
        }
        if (name === 'quad' || name === 'qquad') {
          result += name === 'qquad' ? '  ' : ' ';
          p = nextPos;
          continue;
        }
        const symbol = LATEX_SYMBOLS[name];
        if (symbol !== undefined) {
          result += symbol;
          p = nextPos;
          continue;
        }
        // 未知命令：去掉反斜杠保留命令名，避免原始 LaTeX 代码外泄
        result += name;
        p = nextPos;
        continue;
      }
      if (ch === '{') {
        const a = readLatexArg(text, p);
        result += convert(a.content);
        p = a.next;
        continue;
      }
      if (ch === '}') {
        p++;
        continue;
      }
      if (ch === '^' || ch === '_') {
        const a = readLatexArg(text, p + 1);
        const arg = convert(a.content).replace(/\s+/g, '');
        const mapped = mapScriptChars(
          arg,
          ch === '^' ? SUPERSCRIPT_MAP : SUBSCRIPT_MAP
        );
        result += mapped ?? `${ch}(${arg})`;
        p = a.next;
        continue;
      }
      result += ch;
      p++;
    }
    return result;
  };

  out = convert(src);
  return out.replace(/[ \t]+/g, ' ').trim();
}

function readableFormulaFallback(formula: string): string {
  const text = latexToUnicode(formula);
  return text || formula;
}

// ─── 基础行内清洗 / 表格工具 ──────────────────────────────────────────

/** 按行内公式规则替换文本中的 `$...$`（避免误伤货币金额等普通美元符）。 */
function replaceInlineDollarMath(
  text: string,
  replacer: (formula: string) => string
): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      out += text.slice(i, Math.min(text.length, i + 2));
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (text[i + 1] === '$') {
        const close = text.indexOf('$$', i + 2);
        if (close !== -1) {
          out += replacer(text.slice(i + 2, close));
          i = close + 2;
          continue;
        }
      } else {
        const end = findInlineDollarMathEnd(text, i);
        if (end !== -1) {
          out += replacer(text.slice(i + 1, end - 1));
          i = end;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** 去掉常见行内 Markdown 标记（xlsx/PDF 等无富文本场景），并把公式转成可读符号。 */
export function stripMarkdownInline(text: string): string {
  const codeSpans: string[] = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codeSpans.push(code);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  out = replaceInlineDollarMath(out, (formula) =>
    readableFormulaFallback(formula)
  );
  out = out
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/\\\|/g, '|');
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, idx: string) => {
    return codeSpans[Number(idx)] ?? '';
  });
  return out;
}

/** xlsx 数值字面量判定（officecli/native 共用，避免重复定义同名常量） */
export const XLSX_NUMERIC_RE = /^-?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/;

export const MARKDOWN_IMAGE_LINE_RE =
  /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)\s*$/;
const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/g;
const TABLE_SEPARATOR_CELL_RE = /^:?-{1,}:?$/;

/** 拆分表格行：保留首尾及中间空单元格，支持 `\|` 转义。 */
export function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** 是否为 Markdown 表格分隔行（|---|:---:|---|）。 */
export function isTableSeparatorRow(cells: readonly string[]): boolean {
  return (
    cells.length > 0 &&
    cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell.trim()))
  );
}

// ─── 围栏 / 公式块 / 表格块解析辅助 ─────────────────────────────────

interface FenceStart {
  char: string;
  length: number;
  language: string;
}

function parseFenceStart(line: string): FenceStart | null {
  const trimmed = line.trimStart();
  const match = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0]!;
  const info = (match[2] ?? '').trim();
  if (char === '`' && info.includes('`')) return null;
  const rawLang = info.split(/\s+/)[0] ?? '';
  const language = rawLang
    .replace(/^\{\.?/, '')
    .replace(/\}$/, '')
    .toLowerCase();
  return { char, length: marker.length, language };
}

function isFenceClose(line: string, char: string, length: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < length) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

function collectFence(
  lines: readonly string[],
  index: number,
  fence: FenceStart
): { text: string; next: number } {
  const body: string[] = [];
  let i = index + 1;
  while (i < lines.length) {
    if (isFenceClose(lines[i]!, fence.char, fence.length)) {
      i++;
      break;
    }
    body.push(lines[i]!);
    i++;
  }
  return { text: body.join('\n'), next: i };
}

type MathBlockKind = '$' | '[';

function isDisplayMathStart(trimmed: string): MathBlockKind | null {
  if (trimmed.startsWith('$$')) return '$';
  if (trimmed.startsWith('\\[')) return '[';
  return null;
}

function collectMathBlock(
  lines: readonly string[],
  index: number,
  kind: MathBlockKind
): { text: string; next: number } {
  const openerLen = 2;
  const closer = kind === '$' ? '$$' : '\\]';
  const first = lines[index]!.trim().slice(openerLen);
  let i = index + 1;
  if (
    first.trimEnd().endsWith(closer) &&
    first.trimEnd().length > closer.length
  ) {
    return {
      text: first.trimEnd().slice(0, -closer.length).trim(),
      next: i,
    };
  }
  let content = first;
  while (i < lines.length) {
    const current = lines[i]!.trimEnd();
    if (current.endsWith(closer)) {
      content += '\n' + current.slice(0, -closer.length);
      i++;
      break;
    }
    content += '\n' + lines[i]!;
    i++;
  }
  return { text: content.trim(), next: i };
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index]?.trim() ?? '';
  const separator = lines[index + 1]?.trim() ?? '';
  if (!header.includes('|') || !separator.includes('|')) return false;
  const sepCells = splitTableRow(separator);
  if (!isTableSeparatorRow(sepCells)) return false;
  return splitTableRow(header).length === sepCells.length;
}

function collectTableRows(
  lines: readonly string[],
  index: number
): { rows: string[][]; next: number } {
  const tableLines: string[] = [];
  let i = index;
  while (i < lines.length) {
    const next = lines[i]!.trim();
    if (!next || !next.includes('|')) break;
    tableLines.push(next);
    i++;
  }
  const rows = tableLines
    .map(splitTableRow)
    .filter((cells) => !isTableSeparatorRow(cells));
  return { rows, next: i };
}

/** mermaid 源码 → 可读文本行（无法渲染图形时的降级呈现，不输出原始围栏）。 */
export function mermaidToReadableLines(source: string): string[] {
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const header = lines[0]!;
  if (/^(flowchart|graph)\b/i.test(header)) {
    const body = lines
      .slice(1)
      .filter(
        (line) =>
          !/^(subgraph|end|classDef|class |style|linkStyle|click|direction)\b/i.test(
            line
          )
      );
    const labelMap = new Map<string, string>();
    const nodeDefRe =
      /([A-Za-z0-9_]+)\s*(?:\[\(([^)\]]*)\)\]|\[([^\]]*)\]|\{([^}]*)\}|\(([^)]*)\)|\(\(([^)]*)\)\))/g;
    for (const line of body) {
      nodeDefRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = nodeDefRe.exec(line)) !== null) {
        const id = match[1]!;
        const label = match.slice(2).find((v) => v !== undefined);
        if (label !== undefined && label.trim()) labelMap.set(id, label.trim());
      }
    }
    const labelOf = (raw: string): string => {
      const idMatch = raw.trim().match(/^([A-Za-z0-9_]+)/);
      const id = idMatch?.[1] ?? raw.trim();
      return labelMap.get(id) ?? id;
    };
    const readable: string[] = [];
    const arrowRe = /--+>|==+>|-\.+->|--x|--o|---/;
    for (const rawLine of body) {
      for (const statement of rawLine.split(';')) {
        const stmt = statement.trim();
        if (!stmt) continue;
        let edgeLabel = '';
        const arrowMatch = stmt.match(arrowRe);
        if (!arrowMatch || arrowMatch.index === undefined) continue;
        const left = stmt.slice(0, arrowMatch.index).trim();
        let right = stmt.slice(arrowMatch.index + arrowMatch[0].length).trim();
        // `A -->|是| B`
        const labelPipe = right.match(/^\|([^|]*)\|\s*(.*)$/);
        if (labelPipe) {
          edgeLabel = labelPipe[1]!.trim();
          right = labelPipe[2]!.trim();
        }
        // `A -- 是 --> B`
        if (!edgeLabel) {
          const labelInline = left.match(/^(.*?)\s+--\s+([^->]+?)\s*$/);
          if (labelInline) {
            edgeLabel = labelInline[2]!.trim();
          }
        }
        const leftClean = left.replace(/\s+--\s+[^->]+?\s*$/, '');
        // `A & B --> C`：逐节点展开
        const leftNodes = leftClean
          .split(/\s*&\s*/)
          .map((v) => v.trim())
          .filter(Boolean);
        const rightNode = right.split(/\s*&\s*/)[0]!.trim();
        if (leftNodes.length === 0 || !rightNode) continue;
        const arrowText = edgeLabel ? ` —[${edgeLabel}]→ ` : ' → ';
        const rightLabel = labelOf(rightNode);
        for (const leftNode of leftNodes) {
          readable.push(`${labelOf(leftNode)}${arrowText}${rightLabel}`);
        }
      }
    }
    if (readable.length > 0) return readable;
    return body;
  }
  if (/^sequenceDiagram\b/i.test(header)) {
    const participants = new Map<string, string>();
    const readable: string[] = [];
    for (const line of lines.slice(1)) {
      const participant = line.match(/^participant\s+(\S+)(?:\s+as\s+(.+))?$/i);
      if (participant) {
        participants.set(
          participant[1]!,
          participant[2]?.trim() || participant[1]!
        );
        continue;
      }
      const message = line.match(
        /^([^:>]+?)(?:->>|-->|->|=>)\s*([^:]+?):\s*(.*)$/
      );
      if (message) {
        const from = participants.get(message[1]!.trim()) ?? message[1]!.trim();
        const to = participants.get(message[2]!.trim()) ?? message[2]!.trim();
        readable.push(`${from} → ${to}：${message[3]!.trim()}`);
        continue;
      }
      if (/^(Note|loop|alt|else|end|opt)\b/i.test(line)) readable.push(line);
    }
    return readable.length > 0 ? readable : lines.slice(1);
  }
  return lines.slice(1);
}

// ─── Markdown 块解析 ─────────────────────────────────────────────────

function isSpecialBlockStart(lines: readonly string[], index: number): boolean {
  const raw = lines[index]!;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^-{3,}$/.test(trimmed)) return true;
  if (parseFenceStart(raw)) return true;
  if (isDisplayMathStart(trimmed)) return true;
  if (MARKDOWN_IMAGE_LINE_RE.test(trimmed)) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (isTableStart(lines, index)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) return true;
  return false;
}

/** 解析 Markdown 为块列表（原生 docx/pptx/html/PDF 与 officecli 表格防线共用）。 */
export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      index++;
      continue;
    }

    const fence = parseFenceStart(raw);
    if (fence) {
      const block = collectFence(lines, index, fence);
      if (fence.language === 'mermaid') {
        blocks.push({ type: 'mermaid', text: block.text });
      } else {
        blocks.push({
          type: 'code',
          language: fence.language || 'text',
          text: block.text,
        });
      }
      index = block.next;
      continue;
    }

    const mathKind = isDisplayMathStart(trimmed);
    if (mathKind) {
      const math = collectMathBlock(lines, index, mathKind);
      if (math.text) blocks.push({ type: 'math', text: math.text });
      index = math.next;
      continue;
    }

    if (/^-{3,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      index++;
      continue;
    }

    const imageMatch = trimmed.match(MARKDOWN_IMAGE_LINE_RE);
    if (imageMatch) {
      blocks.push({
        type: 'image',
        image: { alt: imageMatch[1] ?? '', src: imageMatch[2]! },
      });
      index++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: Math.min(3, headingMatch[1]!.length),
        text: headingMatch[2]!.trim(),
      });
      index++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const current = lines[index]!.trim();
        if (!current.startsWith('>')) break;
        quoteLines.push(current.replace(/^>\s?/, ''));
        index++;
      }
      blocks.push({ type: 'paragraph', text: quoteLines.join('\n') });
      continue;
    }

    if (isTableStart(lines, index)) {
      const table = collectTableRows(lines, index);
      if (table.rows.length > 0)
        blocks.push({ type: 'table', rows: table.rows });
      index = table.next;
      continue;
    }

    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed);
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index]!.trim();
        const match = current.match(/^(?:[-*+]|\d+\.)\s+(.*)$/);
        if (!match) break;
        items.push(match[1]!.trim());
        index++;
      }
      if (items.length > 0) blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const paragraphLines: string[] = [trimmed];
    index++;
    while (index < lines.length && !isSpecialBlockStart(lines, index)) {
      paragraphLines.push(lines[index]!.trim());
      index++;
    }
    blocks.push({ type: 'paragraph', text: paragraphLines.join('\n') });
  }

  return blocks;
}

/**
 * Markdown → 工作表行（用于原生/officecli xlsx）。
 * 表格保留空单元格且跳过 `|---|` 分隔行；代码/公式/流程图转为可读文本行。
 */
export function parseSheetRows(content: string): SheetRow[] {
  const lines = content.split(/\r?\n/);
  const rows: SheetRow[] = [];
  let index = 0;

  while (index < lines.length) {
    const raw = lines[index]!;
    const line = raw.trim();
    if (!line || /^-{3,}$/.test(line) || MARKDOWN_IMAGE_LINE_RE.test(line)) {
      index++;
      continue;
    }

    const fence = parseFenceStart(raw);
    if (fence) {
      const block = collectFence(lines, index, fence);
      if (fence.language === 'mermaid') {
        for (const readable of mermaidToReadableLines(block.text)) {
          rows.push({ cells: [readable], bold: false });
        }
      } else {
        for (const codeLine of block.text.split('\n')) {
          rows.push({ cells: [codeLine], bold: false });
        }
      }
      index = block.next;
      continue;
    }

    const mathKind = isDisplayMathStart(line);
    if (mathKind) {
      const math = collectMathBlock(lines, index, mathKind);
      if (math.text) {
        rows.push({ cells: [latexToUnicode(math.text)], bold: true });
      }
      index = math.next;
      continue;
    }

    if (isTableStart(lines, index)) {
      const table = collectTableRows(lines, index);
      let firstDataRow = true;
      for (const cells of table.rows) {
        if (cells.length === 1 && cells[0] === '') continue;
        rows.push({
          cells: cells.map((cell) => stripMarkdownInline(cell)),
          bold: firstDataRow,
        });
        firstDataRow = false;
      }
      index = table.next;
      continue;
    }

    let text = line;
    let bold = false;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      text = stripMarkdownInline(heading[1]!.trim());
      bold = true;
    } else if (/^[-*+]\s+/.test(line)) {
      text = `• ${stripMarkdownInline(line.replace(/^[-*+]\s+/, ''))}`;
    } else {
      text = stripMarkdownInline(line);
    }
    rows.push({ cells: [text], bold });
    index++;
  }

  return rows;
}

/** Markdown → 幻灯片结构（`---` 分页，`#` 为页标题，其余为正文/表格/图片/代码/公式/流程图）。 */
export function parsePptxSlides(content: string): MarkdownSlide[] {
  const lines = content.split(/\r?\n/);
  const slides: MarkdownSlide[] = [];
  const createSlide = (): MarkdownSlide => ({
    title: '',
    lines: [],
    tables: [],
    images: [],
    codeBlocks: [],
    diagrams: [],
    equations: [],
  });
  let current = createSlide();
  let hasContent = false;

  const flush = (): void => {
    if (hasContent) slides.push(current);
    current = createSlide();
    hasContent = false;
  };

  let index = 0;
  while (index < lines.length) {
    const raw = lines[index]!;
    const line = raw.trim();
    if (/^-{3,}$/.test(line)) {
      flush();
      index++;
      continue;
    }
    if (!line) {
      index++;
      continue;
    }
    hasContent = true;

    const fence = parseFenceStart(raw);
    if (fence) {
      const block = collectFence(lines, index, fence);
      if (fence.language === 'mermaid') {
        current.diagrams.push(block.text);
      } else {
        current.codeBlocks.push({
          language: fence.language || 'text',
          text: block.text,
        });
      }
      index = block.next;
      continue;
    }

    const mathKind = isDisplayMathStart(line);
    if (mathKind) {
      const math = collectMathBlock(lines, index, mathKind);
      if (math.text) current.equations.push(math.text);
      index = math.next;
      continue;
    }

    const imageMatch = line.match(MARKDOWN_IMAGE_LINE_RE);
    if (imageMatch) {
      current.images.push({
        alt: imageMatch[1] ?? '',
        src: imageMatch[2]!,
      });
      index++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const text = heading[2]!.trim();
      if (heading[1]!.length === 1 && !current.title) {
        current.title = text;
      } else if (text) {
        current.lines.push(text);
      }
      index++;
      continue;
    }

    if (isTableStart(lines, index)) {
      const table = collectTableRows(lines, index);
      if (table.rows.length > 0) current.tables.push(table.rows);
      index = table.next;
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      current.lines.push(`• ${line.replace(/^[-*+]\s+/, '')}`);
    } else if (/^>\s?/.test(line)) {
      current.lines.push(line.replace(/^>\s?/, ''));
    } else {
      current.lines.push(line);
    }
    index++;
  }
  flush();

  if (slides.length === 0) {
    slides.push(createSlide());
  }
  return slides;
}

// ─── 行内公式占位提取（officecli 富内容注入用） ───────────────────────

/** 生成不会与正文冲突的行内公式占位符前缀。 */
export function createInlineMathTokenPrefix(content: string): string {
  let prefix = 'LIRIMATHPLACEHOLDER';
  while (content.includes(prefix)) prefix += 'X';
  return prefix;
}

/** 查找 `$...$` 行内公式的结束位置（含闭合 `$`），非公式返回 -1。 */
function findInlineDollarMathEnd(text: string, start: number): number {
  const first = text[start + 1];
  if (first === undefined || /\s/.test(first)) return -1;
  for (let j = start + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === '\n') return -1;
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === '$') {
      if (j === start + 1) return -1;
      if (/\s/.test(text[j - 1]!)) return -1;
      const next = text[j + 1];
      if (next !== undefined && /[0-9]/.test(next)) return -1;
      return j + 1;
    }
  }
  return -1;
}

/**
 * 把文本中的行内公式（`$...$`、`\(...\)`、行内 `$$...$$`/`\[...\]`）替换为占位符，
 * 跳过围栏代码块与行内代码；返回替换后的文本与公式清单。
 */
export function extractInlineMath(
  markdown: string,
  tokenPrefix = 'LIRIMATHPLACEHOLDER',
  startIndex = 0
): ExtractedInlineMath {
  const formulas: InlineMathFormula[] = [];
  const makeToken = (formula: string): string => {
    const token = `${tokenPrefix}${startIndex + formulas.length}END`;
    formulas.push({ token, formula });
    return token;
  };
  let out = '';
  let i = 0;
  const len = markdown.length;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      const lineEnd = markdown.indexOf('\n', i);
      const line = markdown.slice(i, lineEnd === -1 ? len : lineEnd);
      const fence = parseFenceStart(line);
      if (fence) {
        out += line;
        let j: number;
        if (lineEnd === -1) {
          j = len;
        } else {
          out += '\n';
          j = lineEnd + 1;
        }
        while (j < len) {
          const nextEnd = markdown.indexOf('\n', j);
          const nextLine = markdown.slice(j, nextEnd === -1 ? len : nextEnd);
          out += nextLine;
          if (nextEnd === -1) {
            j = len;
          } else {
            out += '\n';
            j = nextEnd + 1;
          }
          if (isFenceClose(nextLine, fence.char, fence.length)) break;
        }
        i = j;
        atLineStart = true;
        continue;
      }
    }

    const ch = markdown[i]!;
    if (ch === '\\') {
      if (markdown[i + 1] === '(') {
        const close = markdown.indexOf('\\)', i + 2);
        if (close !== -1) {
          const formula = markdown.slice(i + 2, close).trim();
          if (formula) {
            out += makeToken(formula);
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      }
      if (markdown[i + 1] === '[') {
        const close = markdown.indexOf('\\]', i + 2);
        if (close !== -1) {
          const formula = markdown.slice(i + 2, close).trim();
          if (formula) {
            out += makeToken(formula);
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      }
      const take = Math.min(len, i + 2);
      out += markdown.slice(i, take);
      i = take;
      atLineStart = false;
      continue;
    }

    if (ch === '`') {
      let tickLen = 0;
      while (markdown[i + tickLen] === '`') tickLen++;
      const ticks = '`'.repeat(tickLen);
      const close = markdown.indexOf(ticks, i + tickLen);
      if (close !== -1) {
        out += markdown.slice(i, close + tickLen);
        i = close + tickLen;
      } else {
        out += markdown.slice(i, i + tickLen);
        i += tickLen;
      }
      atLineStart = false;
      continue;
    }

    if (ch === '$') {
      if (markdown[i + 1] === '$') {
        const close = markdown.indexOf('$$', i + 2);
        if (close !== -1) {
          const formula = markdown.slice(i + 2, close).trim();
          if (formula) {
            out += makeToken(formula);
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
        out += '$$';
        i += 2;
        atLineStart = false;
        continue;
      }
      const end = findInlineDollarMathEnd(markdown, i);
      if (end !== -1) {
        const formula = markdown.slice(i + 1, end - 1);
        out += makeToken(formula);
        i = end;
        atLineStart = false;
        continue;
      }
      out += '$';
      i++;
      atLineStart = false;
      continue;
    }

    out += ch;
    i++;
    atLineStart = ch === '\n';
  }

  return { text: out, formulas };
}

/** 内容中是否存在需要富渲染的公式 / mermaid（供 PDF 等选择引擎）。 */
export function hasAdvancedMarkdown(content: string): boolean {
  for (const block of parseMarkdownBlocks(content)) {
    if (block.type === 'math' || block.type === 'mermaid') return true;
    if (block.type === 'paragraph' || block.type === 'heading') {
      if (extractInlineMath(block.text).formulas.length > 0) return true;
    } else if (block.type === 'list') {
      if (
        block.items.some((item) => extractInlineMath(item).formulas.length > 0)
      ) {
        return true;
      }
    } else if (block.type === 'table') {
      if (
        block.rows.some((row) =>
          row.some((cell) => extractInlineMath(cell).formulas.length > 0)
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

// ─── docx 分段（图片 / mermaid / 块公式从文本中拆出，保持顺序） ────────

export type DocxSegment =
  | { type: 'text'; text: string }
  | { type: 'image'; image: MarkdownImage }
  | { type: 'mermaid'; text: string }
  | { type: 'math'; text: string };

/**
 * 拆分 docx 内容为有序片段：纯文本（交给 markdown 导入）、图片、mermaid 流程图、块级公式。
 * 围栏代码块内部不识别图片/公式，避免误拆。
 */
export function splitDocxSegments(content: string): DocxSegment[] {
  const segments: DocxSegment[] = [];
  let textBuf = '';
  const flushText = (): void => {
    if (textBuf.trim()) segments.push({ type: 'text', text: textBuf });
    textBuf = '';
  };
  const appendLine = (line: string): void => {
    textBuf += line + '\n';
  };

  const lines = content.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    const fence = parseFenceStart(rawLine);
    if (fence) {
      const body: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (isFenceClose(lines[j]!, fence.char, fence.length)) {
          closed = true;
          j++;
          break;
        }
        body.push(lines[j]!);
        j++;
      }
      if (fence.language === 'mermaid') {
        flushText();
        segments.push({ type: 'mermaid', text: body.join('\n') });
      } else {
        appendLine(rawLine);
        for (const bodyLine of body) appendLine(bodyLine);
        if (closed) appendLine(lines[j - 1]!);
      }
      i = j;
      continue;
    }

    const mathKind = isDisplayMathStart(trimmed);
    if (mathKind) {
      const math = collectMathBlock(lines, i, mathKind);
      flushText();
      if (math.text) segments.push({ type: 'math', text: math.text });
      i = math.next;
      continue;
    }

    INLINE_IMAGE_RE.lastIndex = 0;
    let lastIndex = 0;
    let hasImage = false;
    let match: RegExpExecArray | null;
    while ((match = INLINE_IMAGE_RE.exec(rawLine)) !== null) {
      hasImage = true;
      const before = rawLine.slice(lastIndex, match.index);
      if (before) textBuf += before;
      flushText();
      segments.push({
        type: 'image',
        image: { alt: match[1] ?? '', src: match[2]! },
      });
      lastIndex = match.index + match[0].length;
    }
    if (hasImage) {
      const tail = rawLine.slice(lastIndex);
      if (tail) textBuf += tail;
      textBuf += '\n';
      i++;
      continue;
    }

    appendLine(rawLine);
    i++;
  }
  flushText();
  if (segments.length === 0 && content.trim()) {
    segments.push({ type: 'text', text: content });
  }
  return segments;
}

/** CSV-ish 单元格转义（officecli table `data`：分号分行、逗号分列、双引号转义）。 */
export function escapeOfficeCsvCell(value: string): string {
  const text = value.replace(/\r?\n/g, ' ');
  return /[",;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 表格行 → officecli table `data` 属性字符串。 */
export function toOfficeTableData(
  rows: readonly (readonly string[])[]
): string {
  return rows
    .map((row) => row.map((cell) => escapeOfficeCsvCell(cell)).join(','))
    .join(';');
}
