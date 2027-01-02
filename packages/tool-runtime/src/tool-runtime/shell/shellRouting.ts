/**
 * P2（Task 7）：错误 shell 前置拒绝（默认关闭；只提前拒绝，不自动切换执行器/不执行内层脚本）。
 */
import {
  createToolResult,
  ToolExecutionStatus,
  type ToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';
import type { ShellPolicyDecision, ShellKind } from './shellContract';
import { evaluateShellPolicy } from './shellPolicy';

export const WRONG_SHELL_ROUTING_ENV_FLAG = 'FEATURE_SHELL_WRONG_SHELL_ROUTING';

export function isWrongShellRoutingEnabled(
  env: Record<string, string | undefined> = readUtilEnvSnapshot()
): boolean {
  return (
    env[WRONG_SHELL_ROUTING_ENV_FLAG] === 'true' ||
    env['FEATURE_BASH_WRONG_SHELL_ROUTING'] === 'true'
  );
}

export function buildWrongShellRoutingDecision(
  shell: ShellKind,
  command: string,
  env: Record<string, string | undefined> = readUtilEnvSnapshot()
): ShellPolicyDecision | null {
  if (!isWrongShellRoutingEnabled(env)) return null;
  const decision = evaluateShellPolicy({ shell, command });
  return !decision.allowed && decision.code === 'wrong_shell' ? decision : null;
}

export function buildWrongShellRoutingResult(
  shell: ShellKind,
  command: string,
  env: Record<string, string | undefined> = readUtilEnvSnapshot()
): ToolResult<unknown> | null {
  const decision = buildWrongShellRoutingDecision(shell, command, env);
  if (!decision) return null;
  return createToolResult(decision.message, {
    status: ToolExecutionStatus.FAILURE,
    error: decision.message,
    failureKind:
      decision.failureKind === 'safety_blocked'
        ? 'safety_blocked'
        : 'tool_error',
    metadata: {
      code: decision.code,
      replacementTool: decision.replacementTool,
    },
    newMessages: [{ role: 'system', content: `Error: ${decision.message}` }],
  });
}
