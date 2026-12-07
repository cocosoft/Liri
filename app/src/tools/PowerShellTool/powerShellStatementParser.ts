// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PowerShell 脚本的**语句 / 动词解析**（纯函数，无 I/O）。
 *
 * 2026-12-07：从 `PowerShellTool.ts` 抽出（该文件触发 R04-001 2000 行上限）。
 * 白名单（`explainPowerShellNotAllowed`）与只读判定（`powerShellReadOnly`）共用本模块，
 * 避免两套"语句怎么切、动词怎么取"的口径。
 */

/**
 * 按 `;` / 换行把脚本拆成语句（引号内的分隔符不切）。
 *
 * 原实现只取整段脚本的**第一个 token** 做前缀匹配 ⇒ `$f='x'; Get-Item $f` 取到
 * `$f='x';` 被判"不在允许列表"。白名单应按**每条被执行语句**的动词判定。
 */
export function splitPowerShellStatements(command: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      statements.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  statements.push(current);
  return statements.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * P1-2④（2026-11-05）：剥离**前导字符串字面量 + `+` 拼接**，让后续命令继续参与白名单校验。
 *
 * 真机（会话 `session_mvwkdol840f68a0ebe`，19 条 `powershell:allowlist` 中的 2 条）：
 * ```
 * "node: " + (Get-Command node -ErrorAction SilentlyContinue).Source; "bun: " + (Get-Command bun …)
 * ```
 * 旧实现（G3，2026-11-03）遇到引号开头一律判「不是命令」⇒ 语句里唯一的只读命令
 * `Get-Command` **从未被校验**，而整条脚本又因「零动词」被拒 ⇒ 模型看到
 * 「命令「node: 」不在允许列表」，无从自纠。
 *
 * 边界（安全面**不缩小**）：
 *   · 只剥「引号字符串 + `+`」这一种前缀；剥完剩下的部分照常解析 ——
 *     `"x" + (Remove-Item …)` 会得到 `remove-item` ⇒ 仍然拒绝（原因还更准确）；
 *   · 剥完为空（纯字符串语句，如分隔线 `"---"`）⇒ 返回 `null`，由既有零动词规则处理；
 *   · 引号后紧跟别的东西（如 `'…' -f $a`）⇒ 原样返回，交回既有分支（`isReadOnlyFormatExpression`）。
 */
function stripLeadingStringConcat(statement: string): string {
  let cur = statement.trim();
  for (;;) {
    const m = /^(['"])([^'"]*)\1\s*/.exec(cur);
    if (!m) return cur;
    const after = cur.slice(m[0].length).trim();
    if (after.startsWith('+')) {
      cur = after.slice(1).trim();
      continue;
    }
    // 引号后紧跟别的东西（如 `-f`）⇒ 返回**当前位置**（不回到原始串，避免丢掉已剥离的部分）
    return after === '' ? '' : cur;
  }
}

/**
 * 提取一条语句实际执行的命令动词。
 *
 * - 纯注释 / 纯字面量赋值（`$f='x'`）⇒ `null`（不构成命令）；
 * - `$x = Get-Item ...` ⇒ 右侧仍是命令，继续解析；
 * - `(Get-Item x).Length` ⇒ 剥离前导 `(` 后取动词 `get-item`；
 * - **调用运算符** `& node script.js` / `& "C:\...\node.exe"` ⇒ 取被调用程序名
 *   （2026-10-19 修复：此前 `&` 导致动词为 `null` ⇒ 整条脚本被误判"不在允许列表"，
 *   进而连续 3 轮全失败触发 circuit_breaker）；
 * - 点源 `. script.ps1` 仍返回 `null`（`.ps1` 属任意代码，不在白名单 ⇒ 由零动词规则拒绝）。
 */
export function extractPowerShellStatementVerb(
  statement: string
): string | null {
  let rest = statement.trim();
  if (!rest || rest.startsWith('#')) return null;
  // 块界符 / 续行符单独成行时不是命令（`{`、`}`、`)`、`|` 等）
  if (/^[{}()[\]]\s*$/.test(rest)) return null;
  if (rest === '|' || rest === '\\') return null;

  const assignment = rest.match(/^\$[A-Za-z_][\w:]*\s*=\s*/);
  if (assignment) {
    rest = rest.slice(assignment[0].length).trim();
    if (!rest || rest.startsWith("'") || rest.startsWith('"')) return null;
  }

  // FIX-3（2026-10-27）：**哈希表 / 传参键值行**不是命令。
  // 多行字面量 `@{ errors = 0; isError = $true }` 的无 `$` 行此前被当动词
  // （`errors=0` ⇒ 动词 `errors`），产生「命令「errors」不在允许列表」的误杀。
  if (/^[A-Za-z_][\w.-]*\s*[=:]/.test(rest)) return null;

  // 调用运算符：剥离 `&`（点源 `.` 不剥离 ⇒ 保守拒绝脚本）
  const hadCallOperator = /^&\s*/.test(rest);
  rest = rest.replace(/^&\s*/, '');
  if (!rest) return null;

  // P1-2④（2026-11-05）：前导字符串拼接（`"node: " + (Get-Command node).Source`）——
  // 剥掉标签字符串后**继续按命令解析**，使括号里的真实命令进入白名单校验。
  const withoutStringPrefix = stripLeadingStringConcat(rest);
  if (withoutStringPrefix !== rest) {
    if (!withoutStringPrefix) return null; // 纯字符串语句（echo / 分隔线）
    rest = withoutStringPrefix;
  }

  // `& 'C:\Program Files\nodejs\node.exe'` ⇒ 取 basename（仅去 .exe/.cmd/.bat/.com；
  // **不**去 .ps1 —— 避免把 `node.ps1` 误认成 `node`）
  const quotedExe = /^(['"])([^'"]+)\1/.exec(rest);
  if (quotedExe) {
    // G3（2026-11-03）：**没有调用运算符**的引号开头语句是**表达式**，不是命令。
    // 真机 `'{0} | {1}' -f $a,$b` 曾被解析成「命令「{0} | {1}」不在允许列表」——
    // 把格式化字符串当命令名，模型无法据此自纠。表达式改由 `isReadOnlyFormatExpression`
    // 在零动词分支放行，含重定向/管道时仍交回命令判定（不因本修复放宽写文件）。
    if (!hadCallOperator) return null;
    return quotedExe[2]
      .replace(/^.*[/\\]/, '')
      .replace(/\.(exe|cmd|bat|com)$/i, '')
      .toLowerCase();
  }

  // 2026-12-01（真机 `session_mx4hs7jtbd31939fa2`）：**变量开头的只读管道**。
  // `$in | ForEach-Object { … } | Group-Object | Sort-Object` 的首词是变量 ⇒ 旧实现返回
  // null ⇒ 整条脚本被判"纯赋值/注释"拒绝，模型统计文件数的只读任务因此中止。
  // 这里取**管道后第一个 cmdlet** 作为动词，照常走白名单逐语句校验（`| Remove-Item` 仍被拒）。
  if (/^\$[A-Za-z_][\w:]*\s*\|/.test(rest)) {
    const afterPipe = rest.slice(rest.indexOf('|') + 1).trim();
    const piped = afterPipe.match(/^\(?\s*([A-Za-z][\w.-]*)/);
    return piped
      ? piped[1].toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '')
      : null;
  }

  rest = rest.replace(/^\(\s*/, '');
  // 保留点号以识别 `node.ps1` 一类脚本名（旧正则 `[\w-]` 会在 `.` 处截断）
  const verb = rest.match(/^[A-Za-z][\w.-]*/);
  return verb
    ? verb[0].toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '')
    : null;
}

/**
 * 引号外是否出现指定字符（`chars` 为单字符集合）。
 *
 * 引号感知：`'{0} | {1}'` 里的 `|` 在引号内 ⇒ 不算管道。
 * 不处理转义（单引号 `''` / 双引号反引号）—— 那会让配对提前结束、把引号内内容判成
 * 引号外 ⇒ **更严格**（可能误拒，不会误放），安全方向正确。
 */
export function hasUnquotedChar(statement: string, chars: string): boolean {
  let quote: '"' | "'" | null = null;
  for (const ch of statement) {
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (chars.includes(ch)) return true;
  }
  return false;
}

/**
 * G3（2026-11-03）：**只读格式化表达式**放行判定。
 *
 * `'{0} | {1}' -f $a,$b` 是纯内存文本拼接（无 I/O 副作用），但安全门此前把它解析成
 * 「命令「{0} | {1}」不在允许列表」（真机 seq 1420）—— 模型无法据此自纠。
 *
 * 放行条件（**全部**满足；任一不满足 ⇒ 交回命令判定，不放宽写文件/执行面）：
 *  1. 语句以引号字符串开头，且引号闭合后紧跟 `-f` 格式化运算符；
 *  2. **引号外**无 `> < | &`（重定向 / 管道 / 调用运算符）；
 *  3. 全文无 `$(`（命令替换，双引号内也会执行 ⇒ 不分引号内外一律排除）。
 */
/**
 * 纯算术表达式（2026-12-07 会话取证）。
 *
 * `1+1` / `2 * 3.5` 这类无 I/O 的表达式此前被判「脚本没有可执行命令（纯赋值/注释）」⇒
 * 模型做一次快速自检也被拒。只认数字与 `+ - * / %`，出现引号/管道/重定向/变量一律不放行。
 */
export function isReadOnlyArithmeticExpression(statement: string): boolean {
  const trimmed = statement.trim();
  if (!trimmed) return false;
  if (hasUnquotedChar(trimmed, '><|&;`$')) return false;
  return /^-?\d+(?:\.\d+)?(?:\s*[-+*/%]\s*-?\d+(?:\.\d+)?)+$/.test(trimmed);
}

export function isReadOnlyFormatExpression(statement: string): boolean {
  const trimmed = statement.trim();
  const quote = trimmed[0];
  if (quote !== "'" && quote !== '"') return false;
  if (trimmed.includes('$(')) return false;

  const closeAt = trimmed.indexOf(quote, 1);
  if (closeAt < 0) return false; // 引号未闭合 ⇒ 不判定
  if (!/^-f\b/i.test(trimmed.slice(closeAt + 1).trim())) return false;

  return !hasUnquotedChar(trimmed, '><|&');
}
