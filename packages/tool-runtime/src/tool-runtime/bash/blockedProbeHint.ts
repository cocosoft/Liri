/**
 * 只读探测命令的**出路提示**（P2-2，2026-11-04）
 *
 * 背景（《运行态问题排查与修复方案》P2-2）：窗口内 `bash: security_gate_blocked` **21 次**，
 * 形态是 `if exist …` 一类**只读探测**（判断路径/文件是否存在）——模型被拦后没有出路信息，
 * 只能反复换写法重试。
 *
 * ⚠️ **本模块不改安全判定**（CD07：安全门属关键模块）：拦截照旧 fail-closed，只把
 * "这类需求可以用 glob / list / read 工具完成"这一条**出路**附在拦截结果上。
 *
 * 纯函数、无 I/O；平台无关（cmd 与 POSIX 两种写法都识别）。
 */
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';

/** 只读探测命令的形态（仅用于决定是否附提示，**不参与**任何放行判定） */
const READ_ONLY_PROBE_PATTERNS: readonly RegExp[] = [
  /^\s*if\s+(not\s+)?exist\b/i, // cmd: if exist <路径> (…)
  /^\s*test\s+-[efd]\b/, // POSIX: test -e / -f / -d <路径>
  /^\s*\[\s+-[efd]\s/, // POSIX: [ -e / -f / -d <路径> ]
];

/**
 * P4（2026-11-04，前端会话跟踪）：**遍历文件列表的只读循环**（`for %f in (a b c) do @(…)`）。
 *
 * 实测该形态被 `security_analyzer_ask` 拦下（`bash: security_gate_blocked`），模型无出路信息。
 * 仅当循环体**不含**任何破坏性动作时才附提示 —— 循环本身可承载 `del`/`move` 等写操作，
 * 不能一概当"只读"（CS06：不猜测）。
 */
const SHELL_LOOP_PREFIX = /^\s*for\s+(?:\/[a-z]\s+)?%\w+\s+in\s*\(/i;
/** 破坏性动作 / 输出重定向（命中 ⇒ 不当作只读探测） */
const DESTRUCTIVE_TOKENS =
  /(?:^|[\s@(])(?:del|erase|rd|rmdir|rm|mv|move|copy|ren|rename|mkdir|md|setx|reg)(?:\s|$)|>>?/i;

const PROBE_HINT =
  '\n提示: 本次被拦截的是「判断路径/文件是否存在」的**只读探测**命令。' +
  '这类需求请改用 glob / list 工具（列目录、按模式匹配），或 read 工具（读具体文件），' +
  '不必用终端探测；确实需要执行终端命令时，请在命令里说明用途。';

const LOOP_HINT =
  '\n提示: 本次被拦截的是「遍历文件列表」的**只读循环**命令。' +
  '列文件请改用 glob（按模式匹配）或 list（列目录）工具；' +
  // 2026-11-09（会话 `session_mw8fwx3a48ba9e07f9`）：模型两次用 for 循环只为拿"文件大小"，
  // 而旧提示只给 glob/list（都不返回大小）⇒ 它只能反复换写法重试。这里给出**确实能拿到**的命令。
  '查**文件大小/修改时间**用单条只读命令 `dir <文件>`（不要套 for 循环）；' +
  '读文件内容用 file_read 工具，不必用终端循环；' +
  '确实需要执行终端命令时，请在命令里说明用途。';

/**
 * 构造提示文本；命令不属于只读探测 ⇒ **空字符串**（调用方据此不追加）。
 */
export function buildReadOnlyProbeHint(command: string): string {
  if (READ_ONLY_PROBE_PATTERNS.some((re) => re.test(command)))
    return PROBE_HINT;
  if (SHELL_LOOP_PREFIX.test(command) && !DESTRUCTIVE_TOKENS.test(command)) {
    return LOOP_HINT;
  }
  return '';
}

/**
 * 给拦截结果追加出路提示（error / data / 回给模型的消息三处同源追加）。
 *
 * 非只读探测 ⇒ **原对象原样返回**（调用方可据引用相等判定"未改动"）。
 * `failureKind` / `metadata` 等**安全语义字段一律不动** —— 只改可读文案。
 */
export function appendReadOnlyProbeHint(
  result: ToolResult<unknown>,
  command: string
): ToolResult<unknown> {
  const hint = buildReadOnlyProbeHint(command);
  if (!hint) return result;
  return {
    ...result,
    ...(typeof result.error === 'string' ? { error: result.error + hint } : {}),
    ...(typeof result.data === 'string' ? { data: result.data + hint } : {}),
    ...(result.newMessages?.length
      ? {
          newMessages: result.newMessages.map((m) =>
            Object.assign({}, m, { content: `${m.content}${hint}` })
          ),
        }
      : {}),
  };
}
