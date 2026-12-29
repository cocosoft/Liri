/**
 * SpeechSanitizer — 嘴巴可读化改写层（#1851）
 *
 * 纯函数：把不适合朗读的 Markdown/代码/路径/URL/表格/长哈希替换为可朗读指代，
 * 并返回省略回执（kind + preview），供 TTSTool 落盘并在 output/data/schema 回传。
 */

export type SpeechOmittedKind =
  | 'code_block'
  | 'table'
  | 'path'
  | 'url'
  | 'hash';

export interface SpeechOmittedItem {
  kind: SpeechOmittedKind;
  preview: string;
}

export interface SpeechSanitizeResult {
  speakable: string;
  omitted: SpeechOmittedItem[];
}

const MAX_PREVIEW = 80;

function previewOf(value: string): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > MAX_PREVIEW
    ? `${compact.slice(0, MAX_PREVIEW)}…`
    : compact;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?[\s:|-]+\|?\s*$/.test(trimmed) && trimmed.includes('---');
}

function isTableRow(line: string): boolean {
  return line.includes('|') && line.trim().length > 0;
}

/**
 * 把不适合朗读的文本改写为可朗读版本，并记录省略项。
 */
export function sanitizeForSpeech(text: string): SpeechSanitizeResult {
  const omitted: SpeechOmittedItem[] = [];
  const record = (kind: SpeechOmittedKind, value: string): void => {
    omitted.push({ kind, preview: previewOf(value) });
  };

  let out = text;

  // 1) 围栏代码块：省略为「一段 N 行的代码」
  out = out.replace(/```[^\n]*\r?\n([\s\S]*?)```/g, (full, body: string) => {
    record('code_block', full);
    const lineCount = body
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    return `一段 ${Math.max(1, lineCount)} 行的代码`;
  });

  // 2) Markdown 表格：连续含 | 的行块（并含分隔行）省略为「一张表格」
  const lines = out.split(/\r?\n/);
  const tableProcessed: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (
      isTableRow(lines[i]) &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const start = i;
      let end = i + 2;
      while (end < lines.length && isTableRow(lines[end])) end++;
      const block = lines.slice(start, end).join('\n');
      record('table', block);
      tableProcessed.push('一张表格');
      i = end - 1;
    } else {
      tableProcessed.push(lines[i]);
    }
  }
  out = tableProcessed.join('\n');

  // 3) URL：降为「链接地址」
  out = out.replace(/https?:\/\/[^\s，。；;）)」』"'`]+/gi, (url) => {
    record('url', url);
    return '链接地址';
  });

  // 4) 文件路径（Windows 盘符路径 / POSIX 绝对路径 / 带扩展名路径）
  out = out.replace(
    /(?:[A-Za-z]:[\\/][^\s，。；;）)」』"'`]+|(?:\.{0,2}\/)[^\s，。；;）)」』"'`]+|\/[\w.-]+(?:\/[\w.-]+)+(?::\d+)?|[\w.-]+\.(?:ts|tsx|js|jsx|json|md|py|rs|go|java|c|cpp|h|css|html|yml|yaml|toml|sh|ps1)(?::\d+)?)/g,
    (pathText) => {
      record('path', pathText);
      return '文件路径';
    }
  );

  // 5) 行内代码：去反引号保留标识符（不省略）
  out = out.replace(/`([^`\n]+)`/g, '$1');

  // 6) 单行代码（按行）：省略为「一段单行代码」
  out = out.replace(
    /^[ \t]*(?:if|for|while|switch|return|const|let|var|function|class|def|import|export|await|async)\b[^\n]*[;{}()][^\n]*$/gm,
    (codeLine) => {
      record('code_block', codeLine);
      return '一段单行代码';
    }
  );
  // 6b) 正文中的内联单行代码片段（如 if (x) return;）：同样不得逐词朗读
  out = out.replace(
    /\b(?:if|for|while)\s*\([^)\n]*\)\s*[^;\n，。]*;/g,
    (codeSnippet) => {
      record('code_block', codeSnippet);
      return '一段单行代码';
    }
  );

  // 7) 长哈希 / 长数字：替换为可指代内容
  out = out.replace(/\b[0-9a-f]{16,}\b/gi, (hash) => {
    record('hash', hash);
    return '一串哈希';
  });
  out = out.replace(/\b\d{6,}\b/g, (digits) => {
    record('hash', digits);
    return '一串数字';
  });

  out = out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { speakable: out, omitted };
}
