/**
 * 轻量 shell 词法切词（#1994）：去引号、处理反斜杠转义，供安全判据基于 argv 检查
 * 而非原始字符串正则。未闭合引号返回 null（调用方 fail-closed）。
 */
export function tokenizeShellCommand(input: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  const flush = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        hasToken = true;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i];
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += input[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) return null;
  flush();
  return tokens;
}
