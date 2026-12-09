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
 * 边界（S3/A1 2026-11-30 扩面后）：
 * - 覆盖**全部不可豁免的硬拦截**：路径安全 / 危险命令 / PowerShell 包裹（deny 形态）/
 *   分析器与只读参数禁区（deny）/ 白名单 / 沙箱；
 * - **不**拦"批准后可执行"的 ask 形态（分析器 ask / AST 不确定 / 沙箱升级确认 /
 *   `powershell_wrapper_ask`）——否则会把正常审批卡也吞掉；
 * - 只在**工具级审批前**调用，不发卡、不建收件箱项。
 */
import {
  BashSecurityAnalyzer,
  securityIntegrationService,
} from '@openliri/infra/security';
import type { ApprovalPreviewBlock } from '../approvalPreviewRegistry';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { checkApprovalWouldBeBlocked } from './bashSecurityGate';
import { standardizeCommand } from './commandNormalization';

/**
 * 预检专用分析器（懒加载）。
 *
 * 为什么复用同一个类：预检必须与执行期**同一份判定实现**（同一类 + 同一配置来源），
 * 否则"预检通过、重放被拦"会再次出现；构造成本只在首次真的需要预检时支付。
 */
let previewAnalyzer: BashSecurityAnalyzer | null = null;

function getPreviewAnalyzer(): BashSecurityAnalyzer {
  previewAnalyzer ??= new BashSecurityAnalyzer();
  return previewAnalyzer;
}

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
  // 信任级别与执行期**同一来源**（`BashTool` 也用该服务 + 生效 cwd）⇒
  // 不会出现"预检按未受信任工作区拒绝、重放按受信任工作区放行"的口径分裂。
  const trustLevel = securityIntegrationService.getTrustLevelForPath(cwd);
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
    analyzer: getPreviewAnalyzer(),
    cwd,
    ...(trustLevel ? { trustLevel } : {}),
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
