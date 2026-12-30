// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PowerShell 脚本的**语句 / 动词解析**（纯函数，无 I/O）。
 *
 * 2026-12-07：从 `PowerShellTool.ts` 抽出（该文件触发 R04-001 2000 行上限）。
 * 白名单（`explainPowerShellNotAllowed`）与只读判定（`powerShellReadOnly`）共用本模块，
 * 避免两套"语句怎么切、动词怎么取"的口径。
 */

/** FIX-3（2026-10-27）：PowerShell 控制流关键字（白名单/只读/foreach 共用） */
export const POWERSHELL_CONTROL_KEYWORDS = new Set([
  'if',
  'elseif',
  'else',
  'foreach',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'catch',
  'finally',
  'function',
  'param',
  'begin',
  'process',
  'end',
]);

const READONLY_FOREACH_VERB_RE =
  /^(?:get-|test-|select-|where-|foreach-|format-|measure-|group-|sort-|convertto-|convertfrom-|write-output$|write-host$|out-string$|out-null$|compare-object$|join-string$|split-)/i;

/**
 * #2711：受限只读 foreach 判定（`foreach ($x in <只读表达式>) { <只读语句> }`）。
 * 仅放行循环头/循环体都由只读 cmdlet 构成、无写重定向/脚本块/命令替换/外部程序的简单循环。
 */
export function isAllowedReadOnlyPowerShellForeach(statement: string): boolean {
  const text = statement.trim();
  const m =
    /^foreach\s*\(\s*\$[A-Za-z_]\w*\s+in\s+([\s\S]*?)\)\s*\{([\s\S]*)\}\s*$/i.exec(
      text
    );
  if (!m) return false;
  const expr = (m[1] ?? '').trim();
  const body = (m[2] ?? '').trim();
  if (!expr || !body) return false;
  // 脚本块/子表达式/调用运算符/写重定向一律拒绝（保守）
  const unsafe =
    /\$\(|`|\b(?:Invoke-Expression|iex|Start-Process|Stop-Process|Set-Content|Add-Content|Out-File|Set-Item|Remove-Item|New-Item|Copy-Item|Move-Item|Rename-Item|Set-Variable|Remove-Variable|New-Object)\b|(?:^|[^<])>(?!&1)/i;
  if (unsafe.test(expr) || unsafe.test(body)) return false;
  if (/[{}]/.test(body)) return false;
  const masked = maskPowerShellQuotedLiterals(`${expr}\n${body}`);
  const tokens = [...masked.matchAll(/(?:^|[|;&\n])\s*([A-Za-z][\w-]*)/g)].map(
    (mm) => mm[1]!.toLowerCase()
  );
  if (tokens.length === 0) return false;
  for (const verb of tokens) {
    if (POWERSHELL_CONTROL_KEYWORDS.has(verb)) return false;
    if (!READONLY_FOREACH_VERB_RE.test(verb)) return false;
  }
  return true;
}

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

/**
 * issue #2620：纯属性/索引访问表达式（如 `$env:NAME.Length`、`$obj.Prop[0]`）
 * 只读放行；含赋值/重定向/管道/命令替换一律拒绝。
 */
export function isReadOnlyPropertyAccessExpression(statement: string): boolean {
  const trimmed = statement.trim();
  if (!trimmed) return false;
  if (trimmed.includes('$(') || trimmed.includes('`')) return false;
  if (/[=<>|&;{}]/.test(trimmed)) return false;
  return /^(?:\$[A-Za-z_][\w]*(?::[A-Za-z_][\w]*)?|\([^()]+\))(?:(?:\.[A-Za-z_]\w*(?:\([^()]*\))?)|(?:\[[^\[\]]+\]))+$/.test(
    trimmed
  );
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

/**
 * 2026-12-15（会话 `session_mxof4d8dda8faa1a8f`）：屏蔽引号内的**字面量文本**，
 * 供 PowerShell 安全门的方法/静态调用正则扫描使用。
 *
 * 动机：`powershell python -c "…open(p,'w').write('x')…"` 的 `.write(` 位于双引号里的
 * Python 代码，却被 `findDisallowedMethodCall` 当成 PowerShell 方法调用而误拒。
 *
 * 边界（保守，不降低安全面）：
 * - 单引号字符串（PowerShell 不展开）整段替换为空格；`''` 视为转义的单引号。
 * - 双引号字符串：若内部**不含** `$(`，整段替换为空格（纯数据）；
 *   若含 `$(`（可执行子表达式），整段保留原文继续参与扫描（宁可更严，不放过真实调用）。
 * - 反引号转义（双引号内）按两字符跳过。
 */
export function maskPowerShellQuotedLiterals(command: string): string {
  let out = '';
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "'") {
      let j = i + 1;
      while (j < command.length) {
        if (command[j] === "'") {
          if (command[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < command.length) {
        if (command[j] === '`' && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (command[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      const raw = command.slice(i, j);
      out += raw.includes('$(') ? raw : ' '.repeat(j - i);
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function skipPowerShellWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

/** 找与 `openIndex` 处 `{`/`[` 配对的闭括号（引号感知；未配对 −1） */
function findMatchingPowerShellDelimiter(
  text: string,
  openIndex: number,
  open: '{' | '[',
  close: '}' | ']'
): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '`' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function consumePowerShellBraceBlock(
  text: string,
  start: number
): { body: string; next: number } | null {
  const i = skipPowerShellWhitespace(text, start);
  if (text[i] !== '{') return null;
  const end = findMatchingPowerShellDelimiter(text, i, '{', '}');
  if (end < 0) return null;
  return { body: text.slice(i + 1, end), next: end + 1 };
}

/**
 * 解析一条以 `try` 开头的顶层语句为 try/catch/finally 各块正文（未校验内部语句）。
 * 语法不完整 / 无 catch|finally / 尾部有多余内容 ⇒ `null`（调用方按 fail-closed 处理）。
 */
function parsePowerShellTryCatchBodies(statement: string): string[] | null {
  const trimmed = statement.trim();
  const head = /^try\b/i.exec(trimmed);
  if (!head) return null;
  const rest = trimmed.slice(head[0].length);
  const first = consumePowerShellBraceBlock(rest, 0);
  if (!first) return null;
  const bodies = [first.body];
  let idx = first.next;
  let sawHandler = false;
  for (;;) {
    idx = skipPowerShellWhitespace(rest, idx);
    if (idx >= rest.length) break;
    const tail = rest.slice(idx);
    const catchMatch = /^catch\b/i.exec(tail);
    if (catchMatch) {
      sawHandler = true;
      idx += catchMatch[0].length;
      // 可选异常类型限定符（catch 后接 [System.Exception] 等类型）
      for (;;) {
        idx = skipPowerShellWhitespace(rest, idx);
        if (rest[idx] !== '[') break;
        const end = findMatchingPowerShellDelimiter(rest, idx, '[', ']');
        if (end < 0) return null;
        idx = end + 1;
      }
      const block = consumePowerShellBraceBlock(rest, idx);
      if (!block) return null;
      bodies.push(block.body);
      idx = block.next;
      continue;
    }
    const finallyMatch = /^finally\b/i.exec(tail);
    if (finallyMatch) {
      sawHandler = true;
      idx += finallyMatch[0].length;
      const block = consumePowerShellBraceBlock(rest, idx);
      if (!block) return null;
      bodies.push(block.body);
      idx = skipPowerShellWhitespace(rest, block.next);
      if (idx < rest.length) return null;
      break;
    }
    return null;
  }
  return sawHandler ? bodies : null;
}

/** 找 `$(` 的配对 `)`（嵌套括号与引号感知；未配对 −1） */
function findMatchingPowerShellParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '`' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `$()` 子表达式只允许变量/属性链（如 `$_.Exception.Message`）；其余一律视为不可证明安全 */
function hasUnsupportedPowerShellSubexpression(text: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '`' && quote === '"' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (quote === '"' && ch === '"') {
      quote = null;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const end = findMatchingPowerShellParen(text, i + 1);
      if (end < 0) return true;
      const inner = text.slice(i + 2, end).trim();
      if (!/^\$[A-Za-z_][\w:]*(\.[A-Za-z_]\w*)*$/.test(inner)) return true;
      i = end;
    }
  }
  return false;
}

/**
 * 按顶层 `;`/换行切分（感知引号与 `{}` 嵌套）；try/catch/finally 整块保持为一条。
 * 引号/花括号未闭合 ⇒ `null`（调用方回退原解析，保持既有 fail-closed 行为）。
 */
function splitPowerShellTopLevelStatements(command: string): string[] | null {
  const statements: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (command[i + 1] === "'") {
          current += command[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '`' && i + 1 < command.length) {
        current += command[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
    }
    if ((ch === ';' || ch === '\n' || ch === '\r') && braceDepth === 0) {
      statements.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote !== null || braceDepth !== 0) return null;
  statements.push(current);
  return statements.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * 展开顶层 try/catch/finally 块为可逐条校验的语句序列。
 *
 * - 仅处理 `try` 块：内层语句递归展开后交由既有动词白名单逐条校验；
 *   其它控制流（`foreach`/`if`/…）保持原样，继续由控制流分支拒绝。
 * - 不支持的形态（语法不完整 / `$()` 子表达式不是变量或属性链 / 嵌套过深）⇒ `null`
 *   （调用方回退原语句解析，仍按控制流「try」拒绝，fail-closed）。
 * - 对**不含** `try` 的脚本，逐字返回顶层语句序列（与 `splitPowerShellStatements` 同口径，
 *   仅对 `{…}` 内的 `;` 不再误拆）。
 */
export function expandPowerShellTryBlocks(
  command: string,
  depth = 0
): string[] | null {
  if (depth > 8) return null;
  const top = splitPowerShellTopLevelStatements(command);
  if (!top) return null;
  const out: string[] = [];
  for (const statement of top) {
    if (!/^try\b/i.test(statement)) {
      out.push(statement);
      continue;
    }
    const bodies = parsePowerShellTryCatchBodies(statement);
    if (!bodies) return null;
    for (const body of bodies) {
      if (hasUnsupportedPowerShellSubexpression(body)) return null;
      const inner = expandPowerShellTryBlocks(body, depth + 1);
      if (!inner) return null;
      out.push(...inner);
    }
  }
  return out;
}
