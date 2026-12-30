/**
 * 「检索无匹配」判定（P3，2026-11-04 前端会话跟踪）
 *
 * **背景（真机会话实证）**：`dir /b /s /ad 2>nul | findstr /i "mario"` 退出码 1、stdout/stderr
 * 均空 —— 这是 `findstr` / `grep` 的**约定语义**（"没有匹配项"即退出码 1），不是执行失败。
 * 旧实现一律走 `bash: execute_error` + failure 结果 ⇒ 每轮计入 `all-tools-failed`
 * （实测 3 次即触发熔断），模型只能反复重试同一条命令。
 *
 * **判据刻意收窄**（避免把真失败当成功）：
 *   ① 退出码**恰为 1**（2 及以上是语法/IO 错误，照旧失败）；
 *   ② stdout 与 stderr **均为空**（有输出说明检索到了内容或报错）；
 *   ③ 管道/串联的**最后一段**是检索类命令（`findstr` / `grep` / `rg` / `select-string` 等）；
 *   ④ 最后一段**没有输出重定向**（`> file` 时"无匹配"与"写进文件"无法区分）。
 *
 * 2026-11-09（会话 `session_mw8fwx3a48ba9e07f9` 复盘）：无管道形态原先**一律不判无匹配**
 * （怕 `findstr x missing.txt` 把"缺文件"洗成成功）⇒ `cd /d X && findstr /n /c:"…" tests\run-tests.mjs`
 * 这类"目标文件确实存在"的检索仍被记为工具失败，推高熔断计数。现由调用方用
 * `hasExistingSearchFileTarget()` 探测目标文件是否真实存在，成立才放行无管道判据。
 */

// P1-1（2026-11-06）：末段提取与「检查未通过」判定共用（CS01，单一实现）
import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { lastCommandSegment } from './exitSemantics';

/** 检索类命令（最后一段的首个词） */
const SEARCH_COMMANDS = [
  'findstr',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'select-string',
];

/** `2>nul` 是 stderr 丢弃，不是"结果写盘"——判输出重定向前先剥离（2026-12-07） */
const STDERR_TO_NUL_RE = /2>\s*nul\b/gi;

/** 去掉 `2>nul` 丢弃（供"是否需要判重定向"的调用方共用，CS01） */
export function stripStderrDiscard(segment: string): string {
  return segment.replace(STDERR_TO_NUL_RE, '');
}

/** 去掉 stderr 丢弃后，仍含 `>` 才视为"结果写文件" */
export function hasResultRedirect(segment: string): boolean {
  return stripStderrDiscard(segment).includes('>');
}

/** 解析末段检索命令（首个词 + 参数）；非检索命令 / 含输出重定向 ⇒ `null` */
function parseLastSearchSegment(
  command: string
): { first: string; args: string[] } | null {
  const segment = lastCommandSegment(command);
  if (!segment) return null;
  // 输出重定向 ⇒ "无匹配"与"结果写进文件"不可区分（`2>nul` 除外）
  if (hasResultRedirect(segment)) return null;
  const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const head = tokens[0];
  if (!head) return null;
  // 去掉可能的引号包裹与 `.exe` 后缀
  const first = head
    .replace(/^["']|["']$/g, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (!SEARCH_COMMANDS.includes(first)) return null;
  return { first, args: tokens.slice(1) };
}

/** 命令里最后一次 `cd` 的目标目录（`cd /d "X"` / `cd "X"` / `cd X`） */
function lastCdTarget(command: string): string | undefined {
  const re =
    /(?:^|&&|&|;|\|)\s*cd(?:\s+\/d)?\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/gi;
  let match: RegExpExecArray | null;
  let target: string | undefined;
  while ((match = re.exec(command)) !== null) {
    target = match[1] ?? match[2] ?? match[3];
  }
  return target;
}

/**
 * 2026-12-01（真机 `session_mx4fjfgf793972603c`）：Windows `find /c` 的**计数型检索**。
 *
 * 模型用 `git ls-files … | find /c /v ""` 数行数时，0 行会以 exit 1 结束、stdout 输出 `0`
 * —— 与 `findstr`/`grep` 的"无匹配"同义；但原判据要求"stdout 与 stderr 均空"⇒ 不命中
 * ⇒ 被记成普通工具失败（`failureKind` 为空，INV-EC-O2 的归因缺口）。
 *
 * 判据（收窄）：exit 恰为 1 + stderr 空 + **stdout 末行为 `0`** + 末段是 `find` 且带 `/c`。
 * 取末行而非整体：复合命令（`a | find /c … & echo --- & b | find /c …`）会把多段输出
 * 拼在一起，计数结果总是在最后一行。
 */
function isWindowsFindCountSegment(command: string): boolean {
  const segment = lastCommandSegment(command);
  if (!segment || hasResultRedirect(segment)) return false;
  const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const head = (tokens[0] ?? '')
    .replace(/^["']|["']$/g, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (head !== 'find') return false;
  return tokens.slice(1).some((t) => /^\/c$/i.test(t));
}

function isWindowsFindZeroCount(
  command: string,
  stdout?: string,
  stderr?: string
): boolean {
  if ((stderr ?? '').trim()) return false;
  if (!isWindowsFindCountSegment(command)) return false;
  const lines = (stdout ?? '').trim().split(/\r?\n/);
  return (lines[lines.length - 1] ?? '').trim() === '0';
}

/** 复合命令中允许出现的只读检索/列举段（首词） */
const MATCHING_SEGMENT_HEADS = new Set([
  'findstr',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'select-string',
  'find',
  'dir',
  'ls',
  // 2026-12-07（会话 `session_mxbt7dyl9a56812e89`）：`where a & where b` 是
  // 只读的"命令是否存在"探针；部分未命中时整条 exit 1，但 stdout 有有效结果。
  'where',
]);

/** git 只读子命令（`stash` 只放行 `stash list/show`，`git stash` 无参是写） */
const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'ls-files',
  'show',
  'rev-list',
  'rev-parse',
  'describe',
  'branch',
  'remote',
]);

/** 单段是否"只读检索/列举/纯输出/git 只读子命令" */
export function isBenignReadonlySegment(segment: string): boolean {
  const s = segment.trim().replace(/^["']|["']$/g, '');
  if (!s) return false;
  const tokens = s.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const head = (tokens[0] ?? '').toLowerCase().replace(/\.exe$/i, '');
  if (head === 'echo' || head === 'cd' || head === '::') return true;
  if (head === 'git') {
    const sub = (tokens[1] ?? '').toLowerCase();
    if (sub === 'stash') return (tokens[2] ?? '').toLowerCase() === 'list';
    return GIT_READONLY_SUBCOMMANDS.has(sub);
  }
  return MATCHING_SEGMENT_HEADS.has(head);
}

/**
 * 2026-12-01（真机 `session_mx4i9atd1e3c6549a5`）：**复合命令逐段判定**。
 *
 * 背景：`git diff --stat && … && git status --porcelain | findstr /B "??" && …` 这类
 * "统计式"复合命令，`findstr` / `dir` 在**中间段**无匹配 ⇒ 整条 exit 1，但末段是
 * `echo`/`git stash list` ⇒ 旧判据（只看末段）不命中 ⇒ 归因空。
 *
 * 判据（收窄）：至少 2 段、**所有段**都属于只读检索/列举/`echo`/`cd`/git 只读子命令、
 * 无重定向。任一写操作段（`rm`/`del`/`set-content` …）⇒ 不判无匹配（维持失败）。
 */
function isAllBenignReadonlySegments(command: string): boolean {
  if (/[<>]/.test(command)) return false;
  const segments = command
    .split(/\|\||&&|[|;&]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return false;
  // 必须含 `echo` **分隔段**（真机形态是模型手工拼的多段统计：`… ; echo --ts--; …`）。
  // 没有分隔符时无法区分"检索段真的无匹配"与"某段有输出/目标文件缺失" ⇒ 不启用本判据。
  if (!segments.some((s) => /^echo\b/i.test(s))) return false;
  return segments.every(isBenignReadonlySegment);
}

export function isSearchNoMatch(params: {
  command: string | undefined;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  /**
   * 2026-11-09：无管道时，末段检索命令的**目标文件确实存在**（调用方经 fs 探测）。
   * 成立 ⇒ `exit 1 + 双空` 同样是无匹配；不成立 ⇒ 维持旧口径（无法区分"缺文件"）。
   */
  hasExistingFileTarget?: boolean;
}): boolean {
  if (params.exitCode !== 1) return false;
  if ((params.stderr ?? '').trim()) return false;
  const command = params.command ?? '';
  // 2026-12-01：计数型检索的"0 匹配"（stdout 为 "0"，不是双空）
  if (isWindowsFindZeroCount(command, params.stdout, params.stderr))
    return true;
  // 2026-12-01：复合命令逐段判定（全部为只读检索/列举/echo/git 只读子命令）
  if (isAllBenignReadonlySegments(command)) return true;
  if ((params.stdout ?? '').trim()) return false;
  // F3b（2026-11-04，真实执行对照发现）：无管道时必须有"目标文件存在"证据 ——
  // 反例 `findstr x missing.txt`（文件不存在）在本机同样是 exit 1 + 双空。
  if (!command.includes('|') && params.hasExistingFileTarget !== true)
    return false;
  return parseLastSearchSegment(command) !== null;
}

/**
 * 展开 `%VAR%` / `$VAR` / `${VAR}`；任一变量未定义 ⇒ `undefined`（fail-closed）。
 *
 * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：模型用
 * `findstr … "%USERPROFILE%\.pyapp\config.json"` 检索无匹配，旧实现因参数含 `%`
 * 直接跳过 ⇒ 无"目标存在"证据 ⇒ 被判 `tool_error`。
 */
function expandEnvVars(raw: string): string | undefined {
  let unresolved = false;
  const expanded = raw
    .replace(/%([^%]+)%/g, (_m, name: string) => {
      const value = process.env[name];
      if (value === undefined) {
        unresolved = true;
        return '';
      }
      return value;
    })
    .replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
      const name = (a ?? b) as string;
      const value = process.env[name];
      if (value === undefined) {
        unresolved = true;
        return '';
      }
      return value;
    });
  return unresolved ? undefined : expanded;
}

/**
 * `findstr` 的 `/开关`（如 `/n`、`/c:"x"`）。
 *
 * POSIX 绝对路径同样以 `/` 开头（`/tmp/.../tests/*.mjs`）⇒ 不能只看首字符；
 * 开关形态是「`/字母…` 且其后不再出现路径分隔符」（`:` 后的参数字段除外）。
 */
function isFindstrSwitchToken(token: string): boolean {
  return /^\/[A-Za-z]+(?:[:=][^/\\]*)?$/.test(token);
}

/**
 * 末段检索命令是否指向**真实存在的文件**（供 `isSearchNoMatch` 的无管道判据使用）。
 *
 * 解析口径：跳过 `findstr` 的 `/开关`、`grep` 族的 `-开关`；参数先展开环境变量；
 * 通配符只校验**所在目录存在**（通配符目标"无匹配"本身就是要判定的事实）；
 * 其余参数按"相对最后一次 `cd` 目标（缺省 `cwd`）"解析，任一命中真实文件即返回 true。
 * 任何探测失败都按"不存在"处理（fail-closed：维持旧口径，不把真失败洗白）。
 */
export function hasExistingSearchFileTarget(
  command: string,
  cwd?: string
): boolean {
  const parsed = parseLastSearchSegment(command);
  if (!parsed) return false;
  const cdDir = lastCdTarget(command);
  const base = cdDir
    ? resolve(cwd ?? process.cwd(), cdDir)
    : (cwd ?? process.cwd());
  const recursiveSearch =
    parsed.first === 'findstr'
      ? parsed.args.some((arg) =>
          /^\/s$/i.test(arg.replace(/^["']|["']$/g, ''))
        )
      : parsed.args.some((arg) => {
          const a = arg.replace(/^["']|["']$/g, '');
          return (
            /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a) ||
            a === '--recursive' ||
            parsed.first === 'rg'
          );
        });
  for (const raw of parsed.args) {
    const quoted = raw.replace(/^["']|["']$/g, '');
    if (!quoted) continue;
    if (parsed.first === 'findstr' && isFindstrSwitchToken(quoted)) continue;
    if (quoted.startsWith('-')) continue;
    const expanded = expandEnvVars(quoted);
    if (!expanded) continue;
    if (/[*?]/.test(expanded)) {
      // 通配符：只校验所在目录存在（目录不存在 ⇒ 仍是缺路径，fail-closed）
      const sep = Math.max(
        expanded.lastIndexOf('\\'),
        expanded.lastIndexOf('/')
      );
      const dirPart = sep >= 0 ? expanded.slice(0, sep) : '.';
      if (/[*?]/.test(dirPart)) continue;
      const targetDir = isAbsolute(dirPart)
        ? dirPart
        : resolve(base, dirPart || '.');
      try {
        if (statSync(targetDir).isDirectory()) return true;
      } catch {
        // @ignore-catch — 目录探测失败按"不存在"处理
      }
      continue;
    }
    const target = isAbsolute(expanded) ? expanded : resolve(base, expanded);
    try {
      const stat = statSync(target);
      if (stat.isFile()) return true;
      // #1894：递归检索（findstr /s、grep -r、rg）允许以已存在目录为目标；
      // 目录存在且命令支持递归 ⇒ 双空 exit 1 是"无匹配"事实，而非路径错误。
      if (stat.isDirectory() && recursiveSearch) return true;
    } catch {
      // @ignore-catch — 参数不是可读文件 ⇒ 继续看下一个参数（最终返回 false）
    }
  }
  return false;
}
