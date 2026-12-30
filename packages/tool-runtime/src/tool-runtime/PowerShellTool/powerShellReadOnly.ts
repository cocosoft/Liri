// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PowerShell 命令的**只读判定**（供 `PowerShellTool.isReadOnly` 使用）。
 *
 * 2026-12-07（会话复查）：从 `PowerShellTool.ts` 抽出（该文件触发 R04-001 2000 行上限），
 * 同时修正口径 —— 原实现只对整串做 `/^get-/` `/^out-/` 等前缀匹配 ⇒
 * `Get-Date | Out-File out.txt`、`Get-Item a | Remove-Item b`、`Get-Date; node x`
 * 都会被判成**只读**，从而同时跳过审批（`sandboxCoversAsk`）与写隔离
 * （`sandboxRequired=false`）—— 首动词只读、后续段写盘 / 删文件 / 执行任意程序。
 *
 * 现口径：按 `;` / 换行 / `|` / `&` 切成独立段，**每段**都必须只读；
 * 任一段非只读（或无法证明只读）⇒ 整条非只读（保守方向：多进沙箱，不会少）。
 */
import {
  POWERSHELL_READ_ONLY_COMMAND_PATTERNS,
  isReadOnlyBashCommand,
} from '@openliri/infra/security';
import {
  extractPowerShellStatementVerb,
  isAllowedReadOnlyPowerShellForeach,
  isReadOnlyArithmeticExpression,
  isReadOnlyFormatExpression,
  isReadOnlyPropertyAccessExpression,
  splitPowerShellStatements,
} from './powerShellStatementParser';

/** 纯管道后处理 cmdlet（不落盘）；可在段内含 `{`（脚本块）时**不**判只读 */
const READ_ONLY_PIPELINE_VERBS: ReadonlySet<string> = new Set([
  'select-string',
  'format-table',
  'format-list',
  'format-wide',
  'format-custom',
  'out-string',
  'out-host',
  'out-null',
  'out-gridview',
  'out-default',
  'convertto-json',
  'convertfrom-json',
  'write-output',
  'write-host',
  // 属性投影 / 统计（脚本块可执行代码 ⇒ 由 `{` 守卫排除）
  'select-object',
  'sort-object',
  'measure-object',
  'group-object',
  'where-object',
]);

/** 网络读取 cmdlet：无 `-OutFile` / `-SaveAs` 时不落盘（沙箱无意义） */
const READ_ONLY_DOWNLOAD_VERBS: ReadonlySet<string> = new Set([
  'invoke-webrequest',
  'invoke-restmethod',
  'iwr',
  'irm',
]);

/** 把脚本切成「可独立判定的段」：`;` / 换行（语句）与 `|` / `&`（管道 / 调用链），引号内不切 */
function splitPowerShellReadOnlySegments(command: string): string[] {
  const segments: string[] = [];
  for (const statement of splitPowerShellStatements(command)) {
    let current = '';
    let quote: '"' | "'" | null = null;
    let braceDepth = 0;
    for (let i = 0; i < statement.length; i++) {
      const ch = statement[i];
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
      if (ch === '{') {
        braceDepth += 1;
        current += ch;
        continue;
      }
      if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        current += ch;
        continue;
      }
      // `2>&1` / `>&2` 里的 `&` 是重定向的一部分，不是段边界
      if (ch === '&' && statement[i - 1] === '>') {
        current += ch;
        continue;
      }
      // 脚本块内部的管道属于该语句（如只读 foreach 体），交给整体 AST/只读判定
      if (braceDepth === 0 && (ch === '|' || ch === '&')) {
        segments.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    segments.push(current);
  }
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** 引号外是否存在**文件写重定向**（`2>&1` / `>nul` 这类丢弃/合并型不算） */
function hasFileWriteRedirection(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== '>') continue;
    if (command[i + 1] === '&') {
      i += 1; // `>&1`
      continue;
    }
    if (/^nul\b/i.test(command.slice(i + 1, i + 5))) continue; // `>nul`
    return true;
  }
  return false;
}

/** 无动词的段是否**确定无副作用**（注释 / 块界符 / 字面量赋值 / 只读格式化表达式） */
function isBenignNonCommandSegment(segment: string): boolean {
  const s = segment.trim();
  if (!s) return true;
  if (s.startsWith('#')) return true;
  if (/^[{}()[\]]+$/.test(s)) return true;
  const assignment = /^\$[A-Za-z_][\w:]*\s*=\s*([\s\S]*)$/.exec(s);
  if (assignment) {
    // 命令替换在赋值右侧仍会执行 ⇒ 一律非只读
    if (s.includes('$(') || s.includes('`')) return false;
    // 只认纯字面量右侧；`@{…}` / `@(…)` / 方法调用等保守地交回非只读
    return /^(?:'[^']*'|"[^"]*"|-?\d+(?:\.\d+)?|\$null|\$true|\$false)$/i.test(
      (assignment[1] ?? '').trim()
    );
  }
  return isReadOnlyFormatExpression(s) || isReadOnlyArithmeticExpression(s);
}

/** ForEach-Object 的只读脚本块（仅允许 `$_` 属性投影/纯格式化表达式） */
function isReadOnlyForEachObjectSegment(
  segment: string,
  lowerVerb: string
): boolean {
  if (lowerVerb !== 'foreach-object' && lowerVerb !== '%') return false;
  const m = /^(?:foreach-object|%)\s*\{([^{}]*)\}\s*$/i.exec(segment.trim());
  if (!m) return false;
  const body = (m[1] ?? '').trim();
  if (!body || body.includes('$(') || body.includes('`')) return false;
  if (/[;|&]/.test(body)) return false;
  if (isReadOnlyPropertyAccessExpression(body)) return true;
  if (isReadOnlyFormatExpression(body)) return true;
  return (
    /^\$_?(?:\.[A-Za-z_]\w*(?:\[\d+\])?)*$/.test(body) ||
    /^(?:'[^']*'|"[^"]*"|-?\d+(?:\.\d+)?)$/.test(body)
  );
}

/** 单段是否只读（`verb` 为 `extractPowerShellStatementVerb` 的结果） */
function isReadOnlyPowerShellSegment(
  segment: string,
  verb: string | null
): boolean {
  if (verb === null) return isBenignNonCommandSegment(segment);
  const lowerVerb = verb.toLowerCase();
  if (lowerVerb === 'foreach') {
    return isAllowedReadOnlyPowerShellForeach(segment);
  }
  if (isReadOnlyForEachObjectSegment(segment, lowerVerb)) return true;
  if (
    POWERSHELL_READ_ONLY_COMMAND_PATTERNS.some((pattern) =>
      pattern.test(lowerVerb)
    )
  ) {
    return true;
  }
  if (READ_ONLY_PIPELINE_VERBS.has(lowerVerb)) {
    // 脚本块（`{ … }`）可能执行任意代码 ⇒ 不判只读
    return !segment.includes('{');
  }
  if (READ_ONLY_DOWNLOAD_VERBS.has(lowerVerb)) {
    return !/(?:^|\s)[-/](?:outfile|saveas)\b/i.test(segment);
  }
  // `git log` / `bun --version` 等 shell 风格只读命令
  return isReadOnlyBashCommand(segment);
}

/**
 * 整条 PowerShell 命令是否**只读**。
 *
 * 空命令 / 只有注释或纯赋值 ⇒ `false`（不能证明会执行只读命令）。
 */
export function isPowerShellReadOnlyCommand(command: string): boolean {
  const raw = command.trim();
  if (!raw) return false;
  if (hasFileWriteRedirection(raw)) return false;

  const segments = splitPowerShellReadOnlySegments(raw);
  let sawCommand = false;
  for (const segment of segments) {
    const verb = extractPowerShellStatementVerb(segment);
    if (verb !== null) sawCommand = true;
    if (!isReadOnlyPowerShellSegment(segment, verb)) return false;
  }
  return sawCommand;
}
