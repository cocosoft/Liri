/**
 * Shell 工具描述与系统提示的单一来源（Task 6）。
 * Bash/PowerShell 工具 description 与 prompts/tool-descriptions.json 均引用同一份文案。
 */
export type ShellToolName = 'bash' | 'powershell';
export type ShellLocale = 'zh-CN' | 'en-US';

export const SHELL_TOOL_DESCRIPTIONS: Record<
  ShellLocale,
  Record<ShellToolName, string>
> = {
  'zh-CN': {
    bash: '执行 shell 命令。Windows 为 cmd.exe（非 bash；路径用 \\；受管 temp 见 ~/.pyapp/temp）；不要把 PowerShell cmdlet 写进 bash。仅单条或只读串联；if/for/foreach、> 重定向、$()/反引号被拒；输出自动截断，勿用 head/tail。需要 PowerShell 请用 powershell 工具；读/列/搜用 file_read/glob/grep，写文件用 file_write。',
    powershell:
      'Windows 执行 PowerShell。仅支持单条命令或单条管道；控制流（if/for/while/switch/try）被拒，仅支持受限只读 foreach（循环体仅只读 cmdlet）；> 重定向、$()/反引号被拒；输出自动截断，勿用 head/tail。判断/循环拆成多条命令或用 Where-Object/Select-Object 管道；写文件用 file_write，复杂逻辑用 node/python 脚本工具。',
  },
  'en-US': {
    bash: 'Run shell commands. On Windows this is cmd.exe (not bash; use \\ paths and %TEMP%); do not write PowerShell cmdlets in bash. Only a single command or a read-only chain; if/for/foreach, > redirection, $()/backticks are rejected; output is auto-truncated, do not pipe to head/tail. Use the powershell tool for PowerShell; use file_read/glob/grep for reading/listing/searching and file_write for writing files.',
    powershell:
      'Run PowerShell on Windows. Only a single command or single pipeline is supported; control flow (if/for/while/switch/try) is rejected, only restricted readonly foreach is allowed (readonly cmdlets only); > redirection and $()/backticks are rejected; output is auto-truncated, do not pipe to head/tail. Split decisions/loops into multiple commands or use Where-Object/Select-Object pipelines; use file_write for files and node/python script tools for complex logic.',
  },
};

export function getShellToolDescription(
  tool: ShellToolName,
  locale: ShellLocale = 'zh-CN'
): string {
  return (
    SHELL_TOOL_DESCRIPTIONS[locale]?.[tool] ??
    SHELL_TOOL_DESCRIPTIONS['zh-CN'][tool]
  );
}

/** 工具检索提示的单一来源（Task 6：Bash/PowerShell 共用口径、明示平台语义）。 */
export const SHELL_TOOL_SEARCH_HINTS: Record<ShellToolName, string> = {
  bash: 'execute shell commands (Windows: cmd.exe; security checked; no PowerShell cmdlets)',
  powershell:
    'execute PowerShell commands on Windows (readonly cmdlets/pipelines, restricted foreach)',
};

export function getShellToolSearchHint(tool: ShellToolName): string {
  return SHELL_TOOL_SEARCH_HINTS[tool];
}

export function getShellSystemGuide(locale: ShellLocale = 'zh-CN'): string {
  if (locale === 'en-US') {
    return [
      '## Shell tool guidance',
      '- On Windows the `bash` tool runs cmd.exe, not bash; do not put PowerShell cmdlets in bash. Use the powershell tool for cmdlets.',
      '- Redirection (> / >> / <), $()/backticks and command substitution are rejected. Use file_write/file_edit to write files, file_read/glob/grep to read or search.',
      '- Output is auto-truncated; do not pipe to head/tail. Use Where-Object/Select-Object/Measure-Object or node/python script tools for complex loops.',
    ].join('\n');
  }
  return [
    '## Shell 工具使用约定',
    '- Windows 上 `bash` 工具实际运行 cmd.exe（不是 bash）；不要把 PowerShell cmdlet 写进 bash，需要 PowerShell cmdlet 时改用 powershell 工具。',
    '- > / >> / < 重定向、$()/反引号命令替换会被拒绝；写文件用 file_write/file_edit，读/列/搜用 file_read/glob/grep，复杂逻辑用 node/python 脚本工具。',
    '- 输出会自动截断，勿用 head/tail 截取；筛选统计用 Where-Object/Select-Object/Measure-Object 或脚本工具。',
  ].join('\n');
}
