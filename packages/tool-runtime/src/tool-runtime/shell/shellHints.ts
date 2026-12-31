import { getShellCapability, shellDisplayName } from './shellCapabilities';
import type {
  ShellFailureKind,
  ShellKind,
  ShellPolicyDecision,
} from './shellContract';

/** cmd.exe 上常见 POSIX 命令 → 可照抄替代（不包含 bash 内包 powershell -Command） */
export const POSIX_ON_CMD_EQUIVALENTS: Readonly<Record<string, string>> = {
  pwd: 'cd（不带参数即显示当前目录）',
  ls: 'dir',
  cat: 'type',
  head: 'Get-Content <file> -TotalCount <n>',
  tail: 'Get-Content <file> -Tail <n>',
  grep: 'findstr（或直接用 grep 工具）',
  which: 'where',
  rm: 'del（删目录用 rmdir /s /q；仓库文件用专用工具）',
  cp: 'copy',
  mv: 'move',
  mkdir: 'mkdir（cmd 会自动逐级创建）',
  clear: 'cls',
  env: 'set',
  ps: 'tasklist',
  kill: 'taskkill /PID <pid>',
  wc: 'Get-Content <file> | Measure-Object -Line（在 powershell 工具中执行）',
  uniq: 'Get-Content <file> | Get-Unique（在 powershell 工具中执行）',
  sed: "Get-Content <file> -Replace '<old>', '<new>'（在 powershell 工具中执行）",
  awk: 'Get-Content <file> | ForEach-Object { … }（在 powershell 工具中执行）',
  xargs: '… | ForEach-Object { … }（在 powershell 工具中执行）',
  tee: '… | Tee-Object -FilePath <file>（在 powershell 工具中执行）',
};

const SHELL_HINTS_POWERSHELL_CMDLET_RE =
  /^(?:Get|Set|New|Remove|Add|Select|Where|ForEach|Sort|Group|Measure|Format|Out|Write|Start|Stop|Test|Invoke|ConvertTo|ConvertFrom|Import|Export|Copy|Move|Rename|Clear|Join|Split|Tee|Read|Resolve|Update|Wait|Watch|Show|Hide|Enable|Disable|Register|Unregister|Restart|Resume|Suspend|Enter|Exit|Push|Pop|Debug|Trace|Compare|Expand|Compress|Find|Search)-[A-Za-z][\w-]*$/i;

function splitSegments(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < command.length) {
        current += command[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      if (
        (ch === '|' && command[i + 1] === '|') ||
        (ch === '&' && command[i + 1] === '&')
      ) {
        i++;
      }
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

function firstToken(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed) return '';
  const m = /^["']?([\w.-]+)/.exec(trimmed);
  return m ? m[1].toLowerCase().replace(/\.exe$/i, '') : '';
}

export function findPowerShellCmdletToken(command: string): string | null {
  for (const segment of splitSegments(command)) {
    const token = firstToken(segment);
    if (SHELL_HINTS_POWERSHELL_CMDLET_RE.test(token)) return token;
  }
  return null;
}

export function findPosixOnCmdToken(command: string): string | null {
  for (const segment of splitSegments(command)) {
    const token = firstToken(segment);
    if (!token || token === 'mkdir') continue;
    if (Object.prototype.hasOwnProperty.call(POSIX_ON_CMD_EQUIVALENTS, token)) {
      return token;
    }
  }
  return null;
}

function makeWrongShell(
  shell: ShellKind,
  command: string,
  token: string,
  kind: 'powershell-cmdlet' | 'posix'
): ShellPolicyDecision {
  const display = shellDisplayName(shell);
  if (kind === 'powershell-cmdlet') {
    return {
      allowed: false,
      failureKind: 'tool_error',
      code: 'wrong_shell',
      replacementTool: 'powershell',
      message:
        `当前 shell 是 ${display}，「${token}」是 PowerShell cmdlet，不能在此执行。` +
        '请改用 powershell 工具执行该命令；若只是想读/列/搜文件，优先用 file_read/glob/grep。',
    };
  }
  const equivalent = POSIX_ON_CMD_EQUIVALENTS[token] ?? '请使用对应平台工具';
  return {
    allowed: false,
    failureKind: 'tool_error',
    code: 'wrong_shell',
    replacementTool: 'powershell',
    message:
      `当前 shell 是 ${display}，没有 POSIX 命令「${token}」。该工具无法在 ${display} 中直接执行；` +
      `可在 ` +
      'powershell 工具中用等价写法（如 ' +
      equivalent +
      '），或改用 file_read/grep/glob 工具。',
  };
}

/** 识别命令与当前 shell 不匹配（PowerShell cmdlet 写进 bash/cmd，POSIX 命令写进 cmd） */
export function buildWrongShellHint(
  shell: ShellKind,
  command: string
): ShellPolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: true, failureKind: 'success', code: 'ok', message: '' };
  }
  const capability = getShellCapability(shell);
  const psCmdlet = findPowerShellCmdletToken(trimmed);
  if (psCmdlet && !capability.supportsPowerShellCmdlets) {
    return makeWrongShell(shell, trimmed, psCmdlet, 'powershell-cmdlet');
  }
  if (shell === 'windows-cmd') {
    const posixToken = findPosixOnCmdToken(trimmed);
    if (posixToken) {
      return makeWrongShell(shell, trimmed, posixToken, 'posix');
    }
  }
  if (shell === 'powershell' || shell === 'pwsh') {
    const posixToken = findPosixOnCmdToken(trimmed);
    if (posixToken) {
      const equivalent =
        POSIX_ON_CMD_EQUIVALENTS[posixToken] ?? 'PowerShell 等价 cmdlet';
      return {
        allowed: false,
        failureKind: 'tool_error',
        code: 'wrong_shell',
        replacementTool: 'file_read',
        message:
          `当前 shell 是 ${shellDisplayName(shell)}，不支持 POSIX 命令「${posixToken}」。` +
          `请使用 PowerShell 等价写法（${equivalent}），或改用 file_read/grep/glob 工具。`,
      };
    }
  }
  return { allowed: true, failureKind: 'success', code: 'ok', message: '' };
}

export interface ShellHintInput {
  shell: ShellKind;
  code: string;
  command?: string;
  detail?: string;
}

/** 统一错误提示生成器：必须包含当前真实 shell、被拒原因与一条可执行替代 */
export function buildShellHint(input: ShellHintInput): string {
  const display = shellDisplayName(input.shell);
  const command = (input.command ?? '').trim();
  const code = input.code;
  const detail = input.detail?.trim();
  if (
    code === 'wrong_shell' ||
    code === 'wrong_shell_powershell_cmdlet' ||
    code === 'cmd_posix_unavailable' ||
    code === 'posix_on_cmd'
  ) {
    const decision = buildWrongShellHint(input.shell, command);
    if (!decision.allowed && decision.message) return decision.message;
    const token =
      findPowerShellCmdletToken(command) ??
      findPosixOnCmdToken(command) ??
      command.split(/\s+/)[0] ??
      '';
    return (
      `当前 shell 是 ${display}，无法执行该命令${token ? `「${token}」` : ''}。` +
      '请检查 shell 是否匹配：PowerShell cmdlet 请用 powershell 工具；' +
      '读/列/搜文件优先用 file_read/grep/glob，写文件用 file_write。'
    );
  }
  if (
    code === 'ps_control_flow' ||
    code === 'ps_control' ||
    code === 'ps_foreach_readonly' ||
    code === 'control_flow_unsupported'
  ) {
    const verb = detail || command.split(/[\s(]/)[0] || '控制流';
    return (
      `${display} 仅支持单条命令/管道，或仅含只读 cmdlet 的受限只读 foreach（当前控制流「${verb}」被拒）。` +
      '简单筛选请改用管道（Where-Object/Select-Object/Measure-Object）；' +
      '复杂循环/聚合请改用 node/python 脚本工具或拆成多次命令。'
    );
  }
  if (
    code === 'redirect_denied' ||
    code === 'redirection_denied' ||
    code === 'safety_blocked_redirect'
  ) {
    return (
      `${display} 的安全策略拒绝重定向（> / >> / <）。请把写文件改用 file_write / file_edit；` +
      '读取/拼接内容改用 file_read，搜索用 grep。'
    );
  }
  if (
    code === 'command_substitution_denied' ||
    code === 'substitution_denied' ||
    code === 'safety_blocked_substitution'
  ) {
    return (
      `${display} 的安全策略拒绝命令替换（$() / 反引号）。请拆分命令或改用 file_write；` +
      '凭据不要拼进命令行。'
    );
  }
  if (code === 'safety_blocked' || code === 'dangerous_command') {
    return (
      `${display} 的安全策略拒绝了该命令${detail ? `：${detail}` : ''}。` +
      '请改用 file_write/file_edit、file_read/grep/glob 或专用工具，不要把危险构造塞进 shell。'
    );
  }
  if (code === 'path_not_found') {
    return (
      `目标不存在（事实结果）：当前 shell ${display} 下目标路径确实没有（这是事实查询结果，不是命令执行失败）。` +
      '如需确认路径，请用 file_read / glob / list 工具；如需创建目录，请用对应的写工具。'
    );
  }
  if (code === 'unknown_command' || code === 'not_found') {
    const token = command.split(/\s+/)[0] ?? '';
    return (
      `当前 shell 是 ${display}，未找到命令「${token}」。请检查拼写；` +
      '需要 PowerShell 时改用 `powershell` 工具；文件相关操作优先用 file_read/grep/glob。'
    );
  }
  return (
    `当前 shell 是 ${display}；命令被拒（code=${code}${detail ? `，${detail}` : ''}）。` +
    '请改用 file_read/grep/glob/file_write 或对应平台工具。'
  );
}

/** 兼容旧接口的失败类型转换辅助（放在此处避免工具内联第二份判定） */
export function shellFailureKindForCode(code: string): ShellFailureKind {
  if (code.startsWith('wrong_shell') || code.startsWith('ps_')) {
    return 'tool_error';
  }
  if (code.includes('integrity')) {
    return 'sandbox_integrity_blocked';
  }
  if (
    code.includes('redirect') ||
    code.includes('safety') ||
    code.includes('dangerous')
  ) {
    return 'safety_blocked';
  }
  if (code.includes('not_found')) return 'not_found';
  return 'tool_error';
}
