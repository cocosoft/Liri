/**
 * 复合只读命令判定（P1-3，2026-10-27）
 *
 * 背景：`checkBashAllowlist` 对任何含 shell 操作符（`; & | > < 反引号 $`）的命令一律判不安全，
 * 分析器随之**硬 deny**。真机实测（会话 `session_mvoqs1ho875ea6b95e`）：`cd /d X && dir /b`、
 * `dir /s /b *.ts | find /c /v ""` 这类**纯只读串联**连审批机会都没有，长程任务因此反复空转。
 *
 * 口径（**仅放宽"多段只读"这一种形态**，其余一律维持原硬拒）：
 * - 允许的分隔符：`&&`、`||`、`|`、`;`；**Windows(cmd.exe) 下单 `&` 亦为分隔符**（FIX-2）；
 * - **每段**的首命令必须命中只读白名单（或版本查询 / git 只读子命令）；
 * - 出现以下任一即**拒绝**（fail-closed）：
 *   POSIX 语义的 `&`（后台）、重定向 `<` `>`、命令替换 `` ` `` / `$(`、变量展开 `$`、
 *   变量赋值（`VAR=…` 作为段首）、引号未闭合、空段、非常规命令名（含路径/通配）。
 *
 * 设计约束：本函数只回答"是否**全部**为只读串联"，**不**替代危险命令检测
 * （`checkBashDangerousCommand` / 路径检查仍在其之前执行）。
 */

// P2-3（2026-11-03）：清单收敛到 `security/readOnlyCommands.ts`（单一来源）
import {
  READ_ONLY_BASE_COMMANDS,
  VERSION_ONLY_QUERY_PATTERN,
  isGitReadOnlyCommand,
  // P0（2026-11-22）：只读命令的「参数级禁区」（唯一判据）
  findReadonlyArgViolation,
} from './readOnlyCommands';

// P2-3（2026-11-03）：只读基命令 / 版本查询 / git 只读清单收敛到 `readOnlyCommands.ts`
// （FIX-16c：`git -C … log` 等只读全局选项由 `GIT_READ_ONLY_PATTERN` 覆盖）

export interface CompoundReadOnlyVerdict {
  allowed: boolean;
  /** 拒绝原因（`allowed=false` 时必填） */
  reason: string;
  /** 切分后的段（`allowed=true` 时至少 1 段） */
  segments: string[];
}

/**
 * 去除**丢弃/合并型**输出重定向（`2>nul` / `2>&1` / `>/dev/null`），其余原样保留。
 *
 * P1-3（2026-11-06）：`checkBashAllowlist` 原本把 `2>&1` 里的 `>`/`&` 当成 shell operator
 * ⇒ 单条非只读命令（如 `bun test 2>&1`）落入"复合只读"分支被**硬拒**（真机 4 次重试、
 * 报文还误写成"非只读命令（bun）"，连审批机会都没有）。
 *
 * 只剥离**不产生文件写入**的重定向；`> out.txt` / `>>` 原样保留（仍是硬拒面）。
 * 与 `checkCompoundReadOnly` 的 FIX-9 判定同口径（同一组 `nul` / `/dev/null` / `&1` / `&2`）。
 */
export function stripHarmlessRedirects(command: string): string {
  const stripped = command
    .replace(/\s*[12]?>>?\s*(?:nul\b|\/dev\/null\b|&[12])\s*/gi, ' ')
    .trim();
  return stripped.length > 0 ? stripped : command;
}

/**
 * 引号感知切段；同时拒绝重定向 / 命令替换 / 变量展开 / 后台执行。
 *
 * FIX-2（2026-10-27）：`&` 的语义**随 shell 而定** —— POSIX 里是"后台执行"，
 * 而 Windows `cmd.exe` 里是**命令分隔符**（等价换行）。故由 `ampersandSeparator` 决定：
 * 为真时 `&` 按分隔符切段（后续仍逐段过只读白名单），为假时维持 fail-closed。
 */
/**
 * 2026-11-27（D-2）：**纯变量展开**与命令替换分开处理。
 *
 * 背景（台账 2026-10-27 那条）：`SHELL_OPERATORS` 含 `$` ⇒ `echo $HOME` 这类良性命令
 * 被判「变量/命令替换（$）」**硬拒**，连审批机会都没有。但 `$VAR` 与 `$(…)` / 反引号
 * 的风险不是一回事：前者只是取值，后者才是执行。
 *
 * 口径（**只放行最窄的一类**）：
 * - 仅 `$NAME` / `${NAME}`，且 NAME 在**只读环境变量白名单**内；
 * - 仅允许出现在**参数位置**（段首的变量展开会被当成命令名 ⇒ 仍拒）；
 * - `$(…)` / 反引号 / `$1` / `$?` / `$$` 等一律仍按原样拒绝（fail-closed）。
 *
 * 放行后仍要逐段过只读白名单（占位符保留为 `${NAME}` 字面），所以 `find $HOME` 这类
 * 仍会因 `find` 的只读参数禁区被拦。
 */
const READONLY_ENV_VARS = new Set([
  'HOME',
  'USERPROFILE',
  'PWD',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
]);

/** 读 `$NAME` / `${NAME}`；返回占位符与新的游标（非白名单 / 非具名变量 ⇒ `null`） */
function readWhitelistedVariable(
  text: string,
  dollarIndex: number
): { placeholder: string; nextIndex: number } | null {
  const rest = text.slice(dollarIndex + 1);
  if (rest.startsWith('(')) return null; // 命令替换
  const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
  const bare = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
  const name = braced?.[1] ?? bare?.[1];
  if (!name) return null; // `$$` / `$?` / `$1` / 结尾 `$`
  if (!READONLY_ENV_VARS.has(name.toUpperCase())) return null;
  return {
    placeholder: `\${${name}}`,
    nextIndex: dollarIndex + (braced ? braced[0].length : bare![0].length),
  };
}

/**
 * shell 包装器标记（2026-12-07）。
 *
 * Windows 上命令默认由 `cmd.exe` 执行，`$` **不展开**；但 `bash -c "…"` /
 * `powershell -Command "…"` 这类包装器会让内层按 POSIX / PowerShell 语义展开。
 * 含包装器时维持严格的 `$` 判定（fail-closed）；不含时双引号内的 `$` 按字面量处理。
 */
const SHELL_WRAPPER_TOKEN =
  /\b(?:bash|sh|zsh|dash|ksh|mksh|ash|fish|pwsh|powershell|osascript)\b/i;

/** 引号感知切段；同时拒绝重定向 / 命令替换 / 后台执行（白名单变量除外，见上）。 */

function splitSafely(
  command: string,
  windows: boolean
): {
  segments: string[];
  forbidden?: string;
} {
  const segments: string[] = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  /**
   * 2026-12-07（真机 `session_mxd9pwvi7a66313739`）：Windows cmd.exe 不展开 `$`，
   * 但 `findstr /i "\.ts$"` 这类**只读过滤**被误判「变量/命令替换（$）」硬拒（同会话 2 次）。
   * 仅当命令不含 shell 包装器时，双引号内的 `$` 才按字面量放行；其余形态维持原口径。
   */
  const literalDollarInDoubleQuotes =
    windows && !SHELL_WRAPPER_TOKEN.test(command);

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      else buf += ch;
      continue;
    }

    if (inDouble) {
      if (
        ch === '\\' &&
        (next === '"' || next === '\\' || next === '$' || next === '`')
      ) {
        buf += next;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      // 双引号内仍会展开 —— 但白名单只读变量（参数位置）例外（D-2）
      if (ch === '`') return { segments, forbidden: '反引号命令替换' };
      if (ch === '$') {
        // 仅 `$` **后面不可能构成变量/命令替换**时才按字面量（如 findstr 的 `\.ts$`）；
        // `$(` / `${` / `$NAME` / `$1` 等仍走严格分支（Windows 下也可能出现在包装器内层）。
        const nextCh = command[i + 1];
        const dollarIsLiteral =
          literalDollarInDoubleQuotes &&
          (nextCh === undefined || !/[A-Za-z0-9_{($?]/.test(nextCh));
        if (dollarIsLiteral) {
          buf += ch;
          continue;
        }
        const variable =
          buf.trim().length === 0
            ? null
            : readWhitelistedVariable(command, i);
        if (!variable) return { segments, forbidden: '变量/命令替换（$）' };
        buf += variable.placeholder;
        i = variable.nextIndex;
        continue;
      }
      // B2-2（2026-10-30，issue #36）：引号内的 `>` / `<` 是**普通字符**，不是重定向。
      // 真机实测 `git show --stat | findstr /c:"=>"` 因模式里的 `>` 被判「重定向」硬拒。
      // 引号外的重定向仍在下方的普通态分支里 fail-closed。
      if (ch === '&' || ch === '|' || ch === ';') {
        // 引号内的 `|`/`&`/`;` 是普通字符（如 findstr 模式），保留
        buf += ch;
        continue;
      }
      buf += ch;
      continue;
    }

    // 普通态
    if (ch === '\\') {
      // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：Windows 下 `\` 是**路径分隔符**，
      // 不是转义符。旧实现无条件吞掉下一个字符 ⇒ `D:\Python\Python313\python.exe`
      // 变成 `D:PythonPython313python.exe`，安全提示显示成"非常规命令名（D:Python...）"。
      if (windows) {
        buf += ch;
        continue;
      }
      if (next !== undefined) {
        buf += next;
        i++;
        continue;
      }
      return { segments, forbidden: '结尾反斜杠' };
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') return { segments, forbidden: '反引号命令替换' };
    if (ch === '$') {
      // D-2：只放行"参数位置 + 白名单只读变量"；段首变量（当命令名）与其它形态仍拒
      const variable =
        buf.trim().length === 0 ? null : readWhitelistedVariable(command, i);
      if (!variable) return { segments, forbidden: '变量/命令替换（$）' };
      buf += variable.placeholder;
      i = variable.nextIndex;
      continue;
    }
    // FIX-9（2026-10-27）：**丢弃/合并型重定向**不算"写文件"——
    // `dir x 2>nul` / `cmd 2>&1` / `cmd >/dev/null` 是 Windows/POSIX 最常见的
    // "静音 stderr"写法，真机 21 条 analyzer deny 里多例因此被拒（`where /r … 2>nul`）。
    // 仅放行"目标为 nul / /dev/null / &1 / &2"的形态；`> out.txt`、`>>` 仍拒绝。
    if (ch === '>') {
      const discard = /^>\s*(?:nul\b|\/dev\/null\b|&[12])/i.exec(
        command.slice(i)
      );
      if (discard) {
        buf += discard[0];
        i += discard[0].length - 1;
        continue;
      }
      return { segments, forbidden: `重定向（${ch}）` };
    }
    if (ch === '<') return { segments, forbidden: `重定向（${ch}）` };

    if (ch === '&') {
      if (next === '&') {
        segments.push(buf);
        buf = '';
        i++;
        continue;
      }
      // FIX-2：cmd.exe 下 `&` 是分隔符（单 `&`），按段切开继续逐段判定
      if (windows) {        segments.push(buf);
        buf = '';
        continue;
      }
      return { segments, forbidden: '后台执行（&）' };
    }
    if (ch === '|') {
      if (next === '|') {
        segments.push(buf);
        buf = '';
        i++;
        continue;
      }
      segments.push(buf);
      buf = '';
      continue;
    }
    if (ch === ';') {
      segments.push(buf);
      buf = '';
      continue;
    }

    buf += ch;
  }

  if (inSingle || inDouble) return { segments, forbidden: '引号未闭合' };
  segments.push(buf);
  return { segments };
}

/**
 * 判定一条命令是否为"全部段皆只读"的串联。
 *
 * FIX-2（2026-10-27）：`&` 按**实际 shell** 解释 —— Windows（cmd.exe）视为分隔符，
 * 其余平台视为后台执行并拒绝。平台可由 `options.platform` 显式注入（单测/跨平台复用）。
 *
 * @example
 * checkCompoundReadOnly('cd /d E:\\X && dir /b')        // allowed
 * checkCompoundReadOnly('dir /s /b *.ts | find /c /v ""') // allowed
 * checkCompoundReadOnly('dir > out.txt')                // 拒绝：重定向
 * checkCompoundReadOnly('cd X && node script.js')       // 拒绝：node 非只读
 * checkCompoundReadOnly('echo a & dir /b', { platform: 'win32' }) // allowed（cmd 分隔符）
 */
export function checkCompoundReadOnly(
  command: string,
  options: { platform?: NodeJS.Platform } = {}
): CompoundReadOnlyVerdict {
  const trimmed = command.trim();
  if (!trimmed) return { allowed: false, reason: '空命令', segments: [] };

  const platform = options.platform ?? process.platform;
  const { segments, forbidden } = splitSafely(trimmed, platform === 'win32');
  if (forbidden) return { allowed: false, reason: forbidden, segments };

  const cleaned: string[] = [];
  for (const raw of segments) {
    const seg = raw.trim();
    if (!seg) return { allowed: false, reason: '存在空段', segments };

    // 变量赋值（`VAR=1` 会改变后续段的环境）
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg)) {
      return { allowed: false, reason: '变量赋值', segments };
    }

    const first = seg.split(/\s+/)[0] ?? '';
    // 只认裸命令名：路径（`./x`、`C:\x`）与通配一律拒绝。
    // 2026-12-06（Windows）：路径前缀只取 **basename** 参与"命令名形态"校验——
    // 否则 `D:\Python\...\python.exe` 会被误报为非常规命令名（诊断文案也不可读）。
    // 安全性不降低：后续只读族判定仍按**完整段**匹配，带路径命令不会因此被自动放行，
    // 只会落到"非只读命令"（可审批）而不是结构风险硬拒。
    const commandName =
      platform === 'win32' ? (first.split(/[\\/]/).pop() ?? first) : first;
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(commandName)) {
      return {
        allowed: false,
        reason: `非常规命令名（${commandName}）`,
        segments,
      };
    }

    // 2026-11-09（真机：`node -v 2>nul & python --version 2>nul & echo --` 被判"非只读命令"）：
    // 切段后 `2>nul` / `2>&1` 会留在段尾，而版本查询 / git 只读是**整串锚定**正则 ⇒ 先剥离
    // 良性重定向再判定（`cleaned` 仍推原段，审批指纹/展示不变）。
    const probe = stripHarmlessRedirects(seg);

    // P0（2026-11-22）：只读族的「写 / 执行型开关」不是只读 ——
    // 单条与复合共用同一判据（`find -exec` / `rg --pre` / `sort -o` / `uniq in out` /
    // `tree -o` / `date -s` / `file -C`）。返回原因不含「非只读命令（」⇒ 调用方按结构风险硬拒，
    // 不给「批准一次即可长期放行」的口子。
    const argViolation = findReadonlyArgViolation(probe);
    if (argViolation) {
      return { allowed: false, reason: argViolation.message, segments };
    }

    if (
      VERSION_ONLY_QUERY_PATTERN.test(probe) ||
      isGitReadOnlyCommand(probe)
    ) {
      cleaned.push(seg);
      continue;
    }

    // 2026-11-22（真机会话 session_mwr473pd502e995dd1 反馈）：`set | findstr /i "PYAPP USERPROFILE"`
    // 是**纯查看**环境变量，却因 `set` 不在只读白名单而被判「非只读命令（set）」并要求审批。
    // `set` 既可能查看（`set` / `set NAME`）也可能赋值（`set NAME=value`），无法整体进白名单，
    // 故按**参数**区分：
    // - 普通形态：含 `=` ⇒ 赋值（写）；否则只读。
    // - `set /a <expr>`：表达式本身无副作用（结果只打印），**只有含赋值运算符才是写**；
    //   需先剔除比较/移位运算符（`==` `!=` `<=` `>=` `<<` `>>`），剩下的 `=` 才是赋值
    //   （含 `+=` `-=` 等复合赋值，其 `<<=` / `>>=` 剔完移位后同样露出 `=`）。
    // - `/a` 必须是 `set` **之后的第一个开关**：`set X=1 /a` 是赋值（`/a` 只是值的一部分），
    //   不能因为串里出现 `/a` 就按算术处理。
    // - 参数里出现 cmd 展开符（`%VAR%` / `!VAR!`）一律不放行：展开可在**参数位置**注入
    //   `NAME=value`，静态看不见 `=`，等于绕过上面的判定。
    if (first.toLowerCase() === 'set') {
      const rest = probe.replace(/^set\b/i, '');
      if (!/[%!]/.test(rest)) {
        const arithmetic = /^\s*\/a\b/i.exec(rest);
        if (arithmetic) {
          const expr = rest.slice(arithmetic[0].length);
          const withoutCompare = expr.replace(/==|!=|<=|>=|<<|>>/g, '');
          if (!/=/.test(withoutCompare)) {
            cleaned.push(seg);
            continue;
          }
        } else if (!rest.includes('=')) {
          cleaned.push(seg);
          continue;
        }
      }
    }

    if (!READ_ONLY_BASE_COMMANDS.has(first.toLowerCase())) {
      return { allowed: false, reason: `非只读命令（${first}）`, segments };
    }
    cleaned.push(seg);
  }

  return { allowed: true, reason: '', segments: cleaned };
}
