/**
 * 统一 Shell 策略（Task 3）：
 * - base command allowlist 委托既有单一来源 `bashCommandPolicy`（只读目录来自 infra/security）
 * - 错误 shell / 重定向 / 命令替换 / 控制流 / 专用工具命令统一返回 ShellPolicyDecision
 */
import type {
  ShellPolicyDecision,
  ShellRequest,
} from './shellContract';
import { buildShellHint, buildWrongShellHint } from './shellHints';
import { isBaseCommandAllowed as isBashBaseCommandAllowed } from '../bash/bashCommandPolicy';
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

  if (request.shell === 'powershell' || request.shell === 'pwsh') {
    for (const statement of splitPowerShellStatements(command)) {
      const verb = extractPowerShellStatementVerb(statement);
      if (!verb || !POWERSHELL_CONTROL_KEYWORDS.has(verb)) continue;
      if (
        verb === 'foreach' &&
        isAllowedReadOnlyPowerShellForeach(statement)
      ) {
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
  }

  return {
    allowed: true,
    failureKind: 'success',
    code: 'ok',
    message: '',
  };
}
