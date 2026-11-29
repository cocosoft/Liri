// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * bash **发卡前可执行性预检**（Q1，2026-11-30）
 *
 * 事故（真机 `session_mx1oo7p87e3cdfc741`）：
 * - `for %d in (…) do @echo …` 被**工具级审批**（`chat/services/permissionGate`）发卡，
 *   文案承诺「用户批准后可继续执行」；用户批准后工具真正执行，却被白名单硬拦截
 *   （`bashSecurityGate.ts` 的 `for` 不在允许列表）⇒ 审批白点 + 白烧一轮。
 *
 * 根因：2026-11-24 的"审批终局预检"只加在 **BashTool 内部**的两条 ask 出口
 * （`BashTool.ts` 的壳包裹 / 分析器分支），而工具级审批发生在**整条 bash 门之前**，
 * 预检无从触发。
 *
 * 本模块把同一判据暴露给"发卡前"使用：**纯函数、无副作用**，与批准后重放的判定
 * 完全同源（都走 `checkWhitelistAndSandbox({bypassAsk:true})`）。
 *
 * 边界（如实）：
 * - 只做**白名单 / 壳包裹 PowerShell / 沙箱危险命令**这一层（即"批准也无法执行"的硬拦截）；
 * - 不替代 bash 门内的其余判定（AST 分析、路径安全等仍由执行期各门判定）；
 * - 只在**工具级审批前**调用，不发卡、不建收件箱项。
 */
import type { ApprovalPreviewBlock } from '../approvalPreviewRegistry';
import type { ToolResult } from '../types/ToolResult';
import { checkApprovalWouldBeBlocked } from './bashSecurityGate';
import { standardizeCommand } from './commandNormalization';

/**
 * 预检 bash 调用：返回非 `null` ⇒ 该命令**即使被批准也会被执行期硬拦截** ⇒ 调用方应直接
 * 返回该拦截结果，不提交审批卡。
 *
 * @param args 工具参数（`command` 必填；`cwd` 用于审批作用域，缺省取进程 cwd）
 */
export function previewBashApprovalBlock(
  args: Record<string, unknown>
): ToolResult<unknown> | null {
  const command = typeof args['command'] === 'string' ? args['command'] : '';
  if (command.trim() === '') return null;

  const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : process.cwd();
  const std = standardizeCommand(command);
  return checkApprovalWouldBeBlocked({
    command,
    std,
    // `bypassAsk=true` 下审批上下文不参与判定（沙箱 ask 分支直接放行）；
    // 这里仍按真实形态填好，避免将来该分支改用审批上下文时静默失真。
    approvalScope: { platform: process.platform, cwd },
    approvalSnapshot: {
      originalCommand: command,
      normalizedCommand: std.normalized,
      rewrites: std.rewrites,
    },
  });
}

/**
 * `previewBashApprovalBlock` 的**窄形状**包装：给权限闸门的 `previewApprovalBlock` 钩子用。
 *
 * 命中硬拦截 ⇒ 返回 `{ message, failureKind }`；可执行 / 无命令 ⇒ `null`。
 */
export function previewBashApproval(
  args: Record<string, unknown>
): ApprovalPreviewBlock | null {
  const block = previewBashApprovalBlock(args);
  if (!block) return null;
  const message =
    typeof block.error === 'string' && block.error !== ''
      ? block.error
      : typeof block.data === 'string'
        ? block.data
        : '安全检查: 该命令即便批准也无法执行';
  return block.failureKind
    ? { message, failureKind: block.failureKind }
    : { message };
}
