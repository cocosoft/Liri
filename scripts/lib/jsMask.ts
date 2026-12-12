/**
 * JS/TS 文本屏蔽与括号配对（**门禁共用单一实现**，CS01）
 *
 * **背景**：`scripts/lint-error-handling.ts`（R17）与
 * `scripts/lint-tool-failure-attribution.ts`（R18）都要在**源码文本级**定位语法结构
 * （catch 块 / 对象字面量）。两处各写一份屏蔽器必然漂移（同一份字符串/注释边角处理
 * 改一处漏一处），故收敛到本模块；新增门禁需屏蔽注释或字符串时**必须复用**此处。
 *
 * **不做什么**：不解析 AST、不做类型信息。文本级判定只用于**棘轮读数**，不等于合规证明
 * （详见各门禁文件的「如实边界」）。
 */

/**
 * 屏蔽注释与字符串/模板字面量内容（**保持长度与换行**，索引与原文一一对应）。
 *
 * 为什么需要屏蔽字面量：括号配对必须只数**真实代码**的 `{` `}` —— 若 `'{'` 出现在
 * 字符串里（如 JSON 片段、模板串），直接按原文配对会提前闭合/越界，导致目标块被漏计。
 * 注释被屏蔽后，`@ignore-catch` 一类标注的检测须改在**原文**上做。
 */
export function maskJs(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < text.length) out += '  ';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch;
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          out += '  ';
          i += 2;
          continue;
        }
        if (text[i] === ch) {
          out += ch;
          i++;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 从 `openIndex`（必为 `{`）起做括号配对，返回块体与结束下标 */
export function matchBrace(
  text: string,
  openIndex: number
): { body: string; end: number } | null {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0)
        return { body: text.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  return null;
}
