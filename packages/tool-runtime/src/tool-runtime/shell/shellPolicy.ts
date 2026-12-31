/**
 * 统一 Shell 策略（Task 3）：
 * - base command allowlist 委托既有单一来源 `bashCommandPolicy`（只读目录来自 infra/security）
 * - 错误 shell / 重定向 / 命令替换 / 控制流 / 专用工具命令统一返回 ShellPolicyDecision
 */
import type { ShellPolicyDecision, ShellRequest } from './shellContract';
import { buildShellHint, buildWrongShellHint } from './shellHints';
import { shellDisplayName } from './shellCapabilities';
import {
  DANGEROUS_COMMANDS,
  DANGEROUS_PATTERNS,
  isBaseCommandAllowed as isBashBaseCommandAllowed,
} from '../bash/bashCommandPolicy';
import { AUTO_MODE_GH_READONLY_SUBCOMMANDS } from '@openliri/infra/security';
import {
  POWERSHELL_CONTROL_KEYWORDS,
  extractPowerShellStatementVerb,
  isAllowedReadOnlyPowerShellForeach,
  splitPowerShellStatements,
} from '../PowerShellTool/powerShellStatementParser';

/** 统一 allowlist 入口（bash / PowerShell 共用的 base command 判定） */
export function isBaseCommandAllowed(baseCommand: string): boolean {
  return isBashBaseCommandAllowed(baseCommand);
}

function stripQuoted(command: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < command.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function hasFileRedirection(command: string): boolean {
  const masked = stripQuoted(command)
    .replace(/2>&1/g, '')
    .replace(/>&[12]/g, '');
  return />{1,2}|</.test(masked);
}

function hasCommandSubstitution(command: string): boolean {
  // bash 双引号内仍会执行 $()；PowerShell 反引号为转义符，但按 D2 统一 fail-closed
  return /\$\(|`/.test(command);
}

function firstCommandToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const clean = trimmed.replace(/^[("'`]+/, '');
  const m = /^([A-Za-z0-9_.:-]+)/.exec(clean);
  return m ? m[1]!.toLowerCase() : '';
}

function isDedicatedToolCommand(command: string): boolean {
  return splitPowerShellStatements(command).some((statement) => {
    const token = firstCommandToken(statement);
    return (
      token === 'officecli' ||
      token.startsWith('officecli__') ||
      token === 'office:edit'
    );
  });
}

function splitShellSegments(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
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
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n') {
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i++;
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 危险命令 token 化（Bash 安全门与共享策略共用同一实现，避免双份匹配逻辑） */
export function tokenizeForDangerousCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const flush = (): void => {
    if (current) {
      tokens.push(current.toLowerCase());
      current = '';
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? '';
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/[\s;|&<>]/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

/** 命中的危险命令（精确/含空格组合；与 Bash 安全门同口径） */
export function findDangerousCommandMatch(command: string): string | null {
  const lowerCommand = command.toLowerCase();
  const tokens = tokenizeForDangerousCommand(lowerCommand);
  return (
    DANGEROUS_COMMANDS.find((dangerousCommand) => {
      const d = dangerousCommand.toLowerCase().trim();
      if (!d) return false;
      return d.includes(' ')
        ? lowerCommand.includes(d)
        : tokens.includes(d);
    }) ?? null
  );
}

/** 命中的危险模式（重置 lastIndex，支持重复调用） */
export function findDangerousPatternMatch(target: string): RegExp | null {
  return (
    DANGEROUS_PATTERNS.find((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(target);
    }) ?? null
  );
}

function isDangerousShellCommand(command: string): boolean {
  return (
    findDangerousCommandMatch(command) !== null ||
    findDangerousPatternMatch(command) !== null
  );
}

function isMutatingGhCommand(command: string): boolean {
  for (const segment of splitShellSegments(command)) {
    const tokens = segment
      .match(/"[^"]*"|'[^']*'|\S+/g)
      ?.map((t) => t.replace(/^["']|["']$/g, '').toLowerCase());
    if (!tokens || tokens[0] !== 'gh') continue;
    const rest = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (rest.length === 0) continue;
    const two = rest.slice(0, 2).join(' ');
    if (
      AUTO_MODE_GH_READONLY_SUBCOMMANDS.has(rest[0]!) ||
      AUTO_MODE_GH_READONLY_SUBCOMMANDS.has(two)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

const POWERSHELL_WRITE_VERB_RE =
  /^(?:set-content|add-content|clear-content|out-file|remove-item|ri|del|erase|rd|rmdir|move-item|rename-item|invoke-webrequest|iwr|invoke-restmethod|irm|start-process|saps|stop-process|spps|invoke-expression|iex|invoke-command|icm|new-object|add-type|format-volume|clear-disk|stop-service|set-service|restart-service|new-service|register-scheduledtask|set-item|remove-itemproperty|set-variable|remove-variable)$/i;

function findPowerShellWriteVerb(command: string): string | null {
  for (const segment of splitShellSegments(command)) {
    const token = firstCommandToken(segment).replace(/\.exe$/i, '');
    if (POWERSHELL_WRITE_VERB_RE.test(token)) return token;
  }
  return null;
}

function findDisallowedBashBaseCommand(
  shell: 'posix-bash' | 'windows-cmd',
  command: string
): string | null {
  for (const segment of splitShellSegments(command)) {
    let text = segment.trim();
    // 跳过 `FOO=bar cmd` 环境变量前缀
    while (/^[A-Za-z_][\w]*=\S*\s+/.test(text)) {
      text = text.replace(/^[A-Za-z_][\w]*=\S*\s+/, '');
    }
    const base = firstCommandToken(text).replace(/\.exe$/i, '');
    if (!base) continue;
    if (base === 'powershell' || base === 'pwsh') return base;
    if (!isBaseCommandAllowed(base)) return base;
  }
  return null;
}

/** Bash / PowerShell 共用的执行策略判定（纯函数、无 I/O） */
export function evaluateShellPolicy(
  request: ShellRequest
): ShellPolicyDecision {
  const command = request.command?.trim() ?? '';
  if (!command) {
    return {
      allowed: false,
      failureKind: 'tool_error',
      code: 'empty_command',
      message: '命令为空，请输入可执行命令。',
    };
  }
  const wrongShell = buildWrongShellHint(request.shell, command);
  if (!wrongShell.allowed) return wrongShell;

  if (isDedicatedToolCommand(command)) {
    return {
      allowed: false,
      failureKind: 'tool_error',
      code: 'shell_tool_denied',
      message:
        'officecli 不在 shell allowlist 中：请改用 office/MCP 工具（office:edit / office:convert / mcp_tool 等）或专用文件工具。',
    };
  }

  if (hasFileRedirection(command)) {
    return {
      allowed: false,
      failureKind: 'safety_blocked',
      code: 'redirect_denied',
      replacementTool: 'file_write',
      message: buildShellHint({
        shell: request.shell,
        code: 'redirect_denied',
        command,
      }),
    };
  }
  if (hasCommandSubstitution(command)) {
    return {
      allowed: false,
      failureKind: 'safety_blocked',
      code: 'command_substitution_denied',
      replacementTool: 'file_write',
      message: buildShellHint({
        shell: request.shell,
        code: 'command_substitution_denied',
        command,
      }),
    };
  }

  if (
    (request.shell === 'posix-bash' || request.shell === 'windows-cmd') &&
    isDangerousShellCommand(command)
  ) {
    return {
      allowed: false,
      failureKind: 'safety_blocked',
      code: 'dangerous_command',
      message: buildShellHint({
        shell: request.shell,
        code: 'safety_blocked',
        command,
        detail: '检测到危险命令模式',
      }),
    };
  }

  if (request.shell === 'powershell' || request.shell === 'pwsh') {
    for (const statement of splitPowerShellStatements(command)) {
      const verb = extractPowerShellStatementVerb(statement);
      if (!verb || !POWERSHELL_CONTROL_KEYWORDS.has(verb)) continue;
      if (verb === 'foreach' && isAllowedReadOnlyPowerShellForeach(statement)) {
        continue;
      }
      return {
        allowed: false,
        failureKind: 'safety_blocked',
        code: 'ps_control_flow',
        replacementTool: 'powershell',
        message: buildShellHint({
          shell: request.shell,
          code: 'ps_control_flow',
          command,
          detail: verb,
        }),
      };
    }
    const writeVerb = findPowerShellWriteVerb(command);
    if (writeVerb) {
      return {
        allowed: false,
        failureKind: 'safety_blocked',
        code: 'ps_write_denied',
        replacementTool: 'file_write',
        message:
          `当前 shell 是 ${shellDisplayName(request.shell)}，写/网络/进程控制命令「${writeVerb}」被拒绝。` +
          '请改用 file_write/file_edit 写文件，用专用/审批工具处理网络与进程操作。',
      };
    }
  }

  if (request.shell === 'posix-bash' || request.shell === 'windows-cmd') {
    const base = findDisallowedBashBaseCommand(request.shell, command);
    if (base === 'powershell' || base === 'pwsh') {
      return {
        allowed: false,
        failureKind: 'tool_error',
        code: 'wrong_shell',
        replacementTool: 'powershell',
        message: `当前 shell 是 ${shellDisplayName(request.shell)}，请直接使用 powershell 工具执行 PowerShell 命令，不要在 shell 中包裹 powershell -Command。`,
      };
    }
    if (isMutatingGhCommand(command)) {
      return {
        allowed: false,
        failureKind: 'permission_denied',
        code: 'command_not_allowed',
        message:
          `当前 shell 是 ${shellDisplayName(request.shell)}，gh 写操作不在只读 allowlist。` +
          '请走审批流程或使用专用工具；只读查询用 gh issue list / gh pr view 等。',
      };
    }
    if (base) {
      return {
        allowed: false,
        failureKind: 'permission_denied',
        code: 'command_not_allowed',
        replacementTool: 'file_write',
        message: buildShellHint({
          shell: request.shell,
          code: 'safety_blocked',
          command,
          detail: `命令「${base}」不在 shell allowlist`,
        }),
      };
    }
  }

  return {
    allowed: true,
    failureKind: 'success',
    code: 'ok',
    message: '',
  };
}
