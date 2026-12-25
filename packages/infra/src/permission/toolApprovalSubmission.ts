// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具审批卡的**唯一构造点**（P1，2026-11-04）。
 *
 * 背景：此前有两个调用点各自拼 Inbox 审批卡 —— 判定前（`PermissionChecker._submitToInbox`）
 * 与执行后（`app/src/chat/manager/toolApproval.ts#submitToolApproval`）。两条触发点都必须保留
 * （执行后路径还要带工具的 `approvalScope`/`approvalSnapshot`），但**字段集与选项集出现了漂移**：
 * 执行后路径的卡没有 `metadata.risk`、`EXTERNAL` 类工具仍给出永久放行选项、且没有 sandbox 留证。
 *
 * 本文件只做一件事：把「卡片长什么样」收敛成纯函数。调用方仍各自负责
 * `inboxManager.submit(...)` 与审计 ②（presented）段。
 *
 * 口径（两侧字段并集，缺省不臆造）：
 * - 选项（P0，2026-11-07 收敛为三档 + 拒绝）：命令类 `approve / allowlist_command /
 *   allowlist_tool / deny`；其余 `approve / allowlist_call / deny`；`EXTERNAL` 只给
 *   `approve / deny`（外部副作用不提供永久放行）；
 * - `risk` 由 `resolveRiskClass()` 统一派生（传工具对象走声明，只传名字退回旧启发式）；
 * - `inputPreview` 统一截断 300 字符，且**先去敏**（R4：与采样共用 `redactSensitiveText`）。
 */

import type { SandboxExecutionSignal } from '@openliri/infra/utils/toolContract/Tool';
import { isCommandToolName } from '@openliri/infra/utils/toolContract/toolRoles';
import { PATH_ARG_KEYS } from '@openliri/infra/utils/toolContract/pathArgs';
import { findWorkspaceEscapeInRoots } from '@openliri/infra/utils/toolContract/pathBoundary';
// 2026-11-25：危险且会按前缀放大的命令（`git push` 等）不得提供"前缀/会话/工具级"档
import { isDangerousPrefixAmplifyingCommand } from './commandPatterns.js';
// R4（2026-11-17）：审批预览与采样共用同一去敏出口（密钥不落 Inbox / 审计）
import { buildRedactedInputPreview } from '@openliri/infra/security';

import {
  resolveApprovalFingerprint,
  previewApprovalFingerprint,
} from './approvalFingerprint.js';
import {
  hashCommandForExecution,
  hashApprovalFingerprint,
  isSessionToolAllowApplicable,
  type ApprovalScope,
  type ApprovalSnapshot,
} from './ApprovedCommandRegistry.js';
import { RiskClass, resolveRiskClass } from './types/RiskClass.js';
import { newApprovalId } from './approvalAudit.js';

/** 审批卡入参（两侧调用点的并集；全部可选字段缺省即不写入） */
export interface ToolApprovalCardInput {
  /**
   * 工具对象或工具名。
   *
   * 只要求 `name`：风险与指纹各自由工具**可选声明**（`riskClass` / `riskClassFor` /
   * `approvalFingerprint`）派生，缺声明时退回名字启发式与全参数指纹。
   * 这样 `PermissionChecker` 的最小 `Tool` 与契约 `Tool` 都能直接传入（不做类型强制转换）。
   */
  toolOrName: string | { name: string };
  /** 本次调用入参 */
  input: Record<string, unknown>;
  /** 会话 id（Inbox 必填） */
  sessionId: string;
  /** 触发原因（执行后路径通常带"需要审批"的理由） */
  approvalReason?: string;
  /** 工具调用 id（前端就地审批用） */
  toolCallId?: string;
  /**
   * B8（2026-11-18）：所属工具轮次（会话 `metadata.roundCounter`）。
   *
   * 只用于**批量合并的同轮次限定**（`canBatchApproval` 要求两卡轮次相等）；
   * 缺省 ⇒ 不写入、该卡不参与合并（无法证明同轮 ⇒ fail-closed 不合并）。
   */
  roundId?: number;
  /**
   * P0-4 / B16（2026-12-15）：所属回合号（事件日志 turn/start 的权威编号）。
   *
   * 审批批准后的续跑按 `(turn, toolCallId, inboxId)` 恢复同一挂起轮，禁止"取最新挂起轮"。
   */
  turn?: number;
  /** 所属长任务 id */
  taskId?: string;
  /** 卡片来源模块（缺省 `permission`） */
  sourceModule?: string;
  /** S1-1：工具声明的执行作用域（执行时须一致才命中放行缓存） */
  approvalScope?: ApprovalScope;
  /** S1-1：审批快照（原始 / 规范化 / 改写项） */
  approvalSnapshot?: ApprovalSnapshot;
  /** PR-3a：沙箱上下文（仅留证，不参与判定） */
  sandbox?: SandboxExecutionSignal;
  /**
   * 2026-12-19（P0 默认安全 · 危险操作可感知）：会话工作区根。
   * 传入后由 `resolveApprovalWorkspaceMarker` 计算「工作区内/外」标记写入卡片文案与
   * `metadata.workspaceMarker`；缺省（调用方拿不到工作区）不臆造标记。
   */
  workspaceRoots?: string[];
  /**
   * P2（2026-12-07）：教训工具前提示（纯文案）。
   *
   * 只追加到卡片 `message`，**不参与**风险分级 / 放行档位 / 指纹与 hash 计算 ⇒
   * 不改变任何审批判定。
   */
  lessonHint?: string;
  /**
   * PTC 子调用审批等待（Phase 3，opt-in）：审批卡由 `code_run` 运行中子调用发起，
   * 批准后由子调用轮询放行缓存继续，**不触发会话续跑/状态收口**。
   */
  ptcSubcall?: boolean;
}

/** 审批卡的「工作区内外」标记（仅路径类入参有值；不编造未知状态） */
export type ApprovalWorkspaceMarker = 'inside' | 'outside' | 'no-workspace';

const WORKSPACE_MARKER_LABELS: Record<ApprovalWorkspaceMarker, string> = {
  inside: '工作区内',
  outside: '工作区外',
  'no-workspace': '未声明工作区（按工作区外处理）',
};

/**
 * 2026-12-19：根据会话工作区根与入参路径计算审批卡的工作区标记。
 *
 * - 入参无路径参数（如 bash 命令）⇒ `undefined`（不显示无意义的标记）；
 * - 调用方拿不到工作区根（`roots === undefined`）⇒ `undefined`（不臆造「外」）；
 * - 声明了工作区根（含空数组 ⇒ 未声明工作区）⇒ 逐个路径参数判定，任一越界即 `outside`。
 */
export function resolveApprovalWorkspaceMarker(
  input: Record<string, unknown>,
  roots?: string[]
): ApprovalWorkspaceMarker | undefined {
  const hasPathArg = PATH_ARG_KEYS.some(
    (key) => typeof input[key] === 'string' && (input[key] as string).trim()
  );
  if (!hasPathArg || roots === undefined) return undefined;
  const cleanRoots = roots.filter(
    (root): root is string => typeof root === 'string' && root.trim() !== ''
  );
  if (cleanRoots.length === 0) return 'no-workspace';
  return findWorkspaceEscapeInRoots(cleanRoots, input) ? 'outside' : 'inside';
}

/** 审批卡（Inbox `submit` 的 `title/message/options/metadata` + 链 id 与哈希） */
export interface ToolApprovalCard {
  approvalId: string;
  risk: RiskClass;
  commandHash: string;
  fingerprintHash: string;
  title: string;
  message: string;
  options: string[];
  metadata: Record<string, unknown>;
}

/** 预览长度上限（输入参数 / 命令的落卡截断，统一 300 字符） */
const INPUT_PREVIEW_MAX_CHARS = 300;

/**
 * 审批卡**选项集**的唯一真源（命令类：本次 / 命令级 / 本工作区 / 本会话工具级 / 工具级 / 拒绝）。
 *
 * 2026-11-08（第三十八轮，真机 `pdca_mw7l43fu`）：LRO 步骤审批卡此前自己写死
 * `['approve','approve_session','deny']` —— P0 收敛后这条路径没跟上（用户看不到
 * 命令级/工具级，只能选已被移除的"本会话都允许"）。抽成本函数供两处共用：
 * - 有命令文本 ⇒ 仅这次 / 命令级 / 本工作区 / 本会话工具级 / 工具级 / 拒绝；
 * - `EXTERNAL` ⇒ 仅本次 / 拒绝（外部副作用不提供永久放行）；
 * - 其余 ⇒ 仅这次 / 同工具+同参数指纹 / 拒绝（非命令类没有"命令"这一层）。
 *
 * 2026-11-24（用户实测「审批后又是一张新卡」）：命令类补 `allowlist_tool_session`
 * —— 模型连续换写法执行同一类命令时，一次点击即可覆盖本会话内该工具的后续审批
 * （仅内存、随会话清理；持久化工具级仍是 `allowlist_tool`）。
 */
export function buildApprovalOptions(params: {
  toolName: string;
  command?: string;
  risk: RiskClass;
}): string[] {
  const { toolName, risk } = params;
  const command = params.command ?? '';
  const isCommandTool =
    isCommandToolName(toolName) && command.trim().length > 0;
  // 2026-11-25（真机 session_mww15fnr1f4e56775e 后续复审）：危险命令只给「仅这次 / 拒绝」。
  // `^git push.*` 这类前缀规则会把 `git push origin main` 放大成 `--force / --mirror`；
  // 会话级前缀（`git push`）同样放大，故连 `allowlist_tool_session` 一并收回。
  if (isCommandTool && isDangerousPrefixAmplifyingCommand(command)) {
    return ['approve', 'deny'];
  }
  if (!isCommandTool) {
    return risk === RiskClass.EXTERNAL
      ? ['approve', 'deny']
      : ['approve', 'allowlist_call', 'deny'];
  }
  const commandOptions = [
    'approve',
    'allowlist_command',
    // G3（2026-11-14）：命令级「本工作区永久信任」—— 精确命令 + 工作区作用域
    'allowlist_workspace_command',
  ];
  // 2026-11-26：只在**能兑现**时下发「本会话内，此工具都允许」——
  // 内联代码解释器（`python -c` / `node -e`）等危险命令选了也不会生效（真机实证）。
  if (isSessionToolAllowApplicable(command)) {
    commandOptions.push('allowlist_tool_session');
  }
  // 2026-11-26（用户裁定）：显式高风险档 —— 本会话内整个工具全部放行（含危险命令 / 内联代码）。
  // 与上面的温和档并存：温和档不可兑现时，用户仍有"本会话内不再弹卡"的出路，但代价可见（高风险）。
  commandOptions.push('allowlist_tool_session_all');
  commandOptions.push('allowlist_tool', 'deny');
  return commandOptions;
}

/**
 * 构造一张工具审批卡。
 *
 * **纯函数**（除 `newApprovalId()` 的序号自增外无副作用）：审计 ①「申请」段由调用方在
 * **确认要新建卡之后**落（同指纹复用既有卡时不重复开链），②「呈现」段由调用方在 submit 成功后落。
 */
export function buildToolApprovalCard(
  params: ToolApprovalCardInput
): ToolApprovalCard {
  const { toolOrName, input, sessionId } = params;
  const toolName =
    typeof toolOrName === 'string' ? toolOrName : toolOrName.name;

  const command = typeof input.command === 'string' ? input.command : '';
  // P1（2026-11-07）：命令类工具扩到 powershell/pwsh（入参同样是 command 文本）。
  // 无命令文本 ⇒ 不给「命令级」档（否则 contentPattern 为空会退化成**整工具**放行）。
  const isCommandTool =
    isCommandToolName(toolName) && command.trim().length > 0;
  const risk = resolveRiskClass(toolOrName, input);

  const approvalFingerprint = resolveApprovalFingerprint(toolOrName, input);
  // 2026-11-08（真机 `pdca_mw6mbd7w`）：**命令类工具的执行侧放行键就是命令文本**——
  // `BashTool` / `PowerShellTool` 都按 `hashCommandForExecution(command)` 查放行缓存。
  // 此前这里对**所有**工具统一用 `hashCommandForExecution(approvalFingerprint)`，而 bash
  // 没有声明 `approvalFingerprint` ⇒ 指纹是 `bash:{"command":"…"}`，与执行端 hash **永不相等**
  // ⇒ 用户批准后重发同一命令仍弹卡（"批了不生效"）。
  const commandHash = isCommandTool
    ? hashCommandForExecution(command)
    : hashCommandForExecution(approvalFingerprint);
  const fingerprintHash = hashApprovalFingerprint(approvalFingerprint);

  // P0（2026-11-07，权限与沙箱拉通方案 §2.2）：审批卡**收敛为三档 + 拒绝**——
  // 具体档位由 `buildApprovalOptions`（唯一真源）决定；后端仍能解析
  // `approve_session` / `approve_task`（存量在途卡片），只是不再作为新卡片选项。
  const options = buildApprovalOptions({ toolName, command, risk });

  const approvalId = newApprovalId();

  const previewText = buildRedactedInputPreview(input, INPUT_PREVIEW_MAX_CHARS);
  const lessonHint = params.lessonHint?.trim() ?? '';
  const workspaceMarker = resolveApprovalWorkspaceMarker(
    input,
    params.workspaceRoots
  );
  const message =
    (params.approvalReason ? `${params.approvalReason}\n` : '') +
    `工具 '${toolName}' 请求执行（风险等级: ${risk}）\n` +
    (command ? `命令: ${command}` : `参数: ${previewText}`) +
    (workspaceMarker
      ? `\n工作区: ${WORKSPACE_MARKER_LABELS[workspaceMarker]}`
      : '') +
    (lessonHint ? `\n${lessonHint}` : '');

  const metadata: Record<string, unknown> = {
    toolName,
    risk,
    sessionId,
    taskId: params.taskId,
    toolCallId: params.toolCallId,
    // B8：仅在同轮次标识可得时写入（缺省即 `undefined` ⇒ 不参与批量合并）
    roundId: params.roundId,
    // P0-4 / B16：审批卡归属回合（续跑绑定键之一）
    ...(typeof params.turn === 'number' && params.turn > 0
      ? { turn: params.turn }
      : {}),
    approvalId,
    commandHash,
    approvalFingerprintHash: fingerprintHash,
    approvalFingerprintPreview: previewApprovalFingerprint(approvalFingerprint),
    approvalScopeKind: 'once',
    command: command || undefined,
    approvalScope: params.approvalScope,
    approvalSnapshot: params.approvalSnapshot,
    sourceModule: params.sourceModule ?? 'permission',
    sandboxMode: params.sandbox?.mode,
    sandboxPermissionLevel: params.sandbox?.permissionLevel,
    inputPreview: previewText,
    ...(workspaceMarker ? { workspaceMarker } : {}),
    ...(lessonHint ? { lessonHint } : {}),
    ...(params.ptcSubcall === true ? { ptcSubcall: true } : {}),
  };

  return {
    approvalId,
    risk,
    commandHash,
    fingerprintHash,
    title: `工具审批: ${toolName}`,
    message,
    options,
    metadata,
  };
}
