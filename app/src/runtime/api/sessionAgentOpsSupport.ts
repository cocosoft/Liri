/**
 * SessionAgentOps 顶层辅助与类型（P3-3 #1824/#1828 自 sessionAgentOps.ts 抽出）
 */
import { isAbsolute } from 'path';
import {
  computeWorkspaceStatus,
  mergeWorkspaceRoots,
  type WorkspaceStatus,
} from '@openliri/infra/utils/toolContract/workspaceRoots';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { computeConversationCounts } from '@openliri/infra/utils/sessionCounts';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session';
import type {
  getConverterEngine,
  FileTypeDetector,
  ConversionResult,
  FileInfo,
  ConversionOptions,
  ToolVisibilityReport,
} from '@modules/tools';
import type {
  ToolInfo,
  ToolCallSpec,
  ToolResult,
  SessionInfo,
  SessionCreateParams,
  AgentProgress,
  ConvertFileParams,
} from './CoreAPI';
import type { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import {
  authorizeToolCall,
  getEffectivePermissionRole,
  getEffectivePermissionRoles,
  type ToolPermissionPort,
} from '@openliri/infra/permission';
import type { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import type { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
import type { ToolManager } from '@modules/tools';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

/** #2824：会话标题统一解析（顶层 title 优先，缺失回退 metadata.title）。 */
export function resolveSessionTitle(
  title: unknown,
  metadata?: unknown
): string {
  if (typeof title === 'string' && title.trim()) return title;
  const md = metadata as { title?: unknown } | undefined;
  return typeof md?.title === 'string' ? md.title : '';
}

export function countConversationMessages(
  messages: Array<{ role: string }> | undefined
): number {
  return computeConversationCounts(messages).messageCount;
}

/** 统计用户消息数 = 对话轮次 */
export function countUserMessages(
  messages: Array<{ role: string }> | undefined
): number {
  return computeConversationCounts(messages).roundCount;
}

/**
 * P1-5（2026-11-05）：消息数/轮次数的**单一口径** —— 持久层优先。
 *
 * 实证：`GET /v1/sessions/{id}` 返回 `messageCount=7`、`roundCount=16`，而同会话
 * `GET /v1/sessions/{id}/messages` 返回 698 条（assistant 147 / tool 533 / user 18）、
 * 导出为 165 条 / 18 轮。根因是本文件用**进程内存** `chatSessions[].messages` 计数，
 * 而该 Map 对未加载/已卸载的会话只持有**切片**（daemon 重启后尤甚）。
 *
 * 口径：持久层有消息 ⇒ 用持久层；持久层为空（新会话尚未落盘）⇒ 回退内存；
 * 两者都空 ⇒ `roundCount` 回退 `metadata.roundCount`（legacy 兜底）。
 */
/**
 * #2811：统一会话顶层计数与 metadata 冗余字段（保证详情/列表/current 同源）。
 */
export function syncSessionCountMetadata(
  metadata: Record<string, unknown> | undefined,
  counts: { messageCount: number; roundCount: number }
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    messageCount: counts.messageCount,
    roundCount: counts.roundCount,
  };
}

export function resolveSessionCounts(params: {
  persistedMessages?: Array<{ role: string }>;
  memoryMessages?: Array<{ role: string }>;
  metadataRoundCount?: number;
}): { messageCount: number; roundCount: number } {
  const persisted = params.persistedMessages ?? [];
  const source =
    persisted.length > 0 ? persisted : (params.memoryMessages ?? []);
  if (source.length === 0) {
    return { messageCount: 0, roundCount: params.metadataRoundCount ?? 0 };
  }
  return {
    messageCount: countConversationMessages(source),
    roundCount: countUserMessages(source),
  };
}

/**
 * P0-1（2026-11-05）：会话工作区状态（**读时派生**，不落库、不改会话状态）。
 *
 * 根列表口径与工具面完全一致（`mergeWorkspaceRoots`：`metadata.workspacePath` 为首根，
 * `metadata.workspaceRoots` 为追加根）；可用性判据同样复用 infra 的 `isUsableDirectory`
 * （`computeWorkspaceStatus` 默认值）⇒ 不会出现"会话说正常、工具说越界"。
 *
 * 只从 **metadata** 派生：项目会话（仅 `projectId`）的 sandboxPath 需查项目库，
 * 详情接口不做这一跳（避免为一次 GET 引入 store 依赖）；这类会话保持 `unbound`，
 * 工具面仍会在首轮按既有逻辑判定并 fail-fast。
 */
export function resolveWorkspaceStatus(
  metadata: Record<string, unknown> | undefined
): WorkspaceStatus {
  // 与工具面同口径：**只认绝对路径**（`resolveSessionWorkspacePath` 忽略相对值/项目名，
  // 存量会话的 `workspacePath` 可能是修复前的项目名 —— 真机实测一条 `proj_…` 存量值，
  // 若把相对值当根会误报「工作区已失效」）。
  const rawPrimary = metadata?.workspacePath;
  const primary =
    typeof rawPrimary === 'string' && isAbsolute(rawPrimary)
      ? rawPrimary
      : undefined;
  const extraRoots = Array.isArray(metadata?.workspaceRoots)
    ? (metadata.workspaceRoots as unknown[]).filter(
        (r): r is string => typeof r === 'string' && isAbsolute(r)
      )
    : undefined;
  const roots = mergeWorkspaceRoots(primary, extraRoots);
  return computeWorkspaceStatus(roots);
}

/** 惰性依赖端口（每次调用求值 ⇒ 与宿主注册/创建时序解耦） */
/** 工具可见性运行时能力（2026-12-27 P1-2 切片 11，由组合根注入） */
export interface ToolVisibilityOps {
  resolveToolVisibilityReport(input: {
    taskType?: string;
    extraCategories: string[];
    overrides: unknown;
    surface: unknown;
    runtimeLoaded?: ReadonlySet<string>;
  }): ToolVisibilityReport[];
  attachToolDescriptions(
    reports: ToolVisibilityReport[],
    descriptions: Map<string, string>
  ): ToolVisibilityReport[];
  isKnownToolCategory(value: string): boolean;
  readToolVisibilityOverrides(): unknown;
  readToolSurfaceProfile(): unknown;
}

export interface SessionAgentOpsDeps {
  getToolManager(): ToolManager;
  /** 工具可见性报表依赖（app 层纯函数，经组合根门面注入） */
  getToolVisibilityOps(): Promise<ToolVisibilityOps>;
  getChatManager(): ChatManager;
  getSessionManager(): SessionManager;
  getSessionMessagesRead(): SessionMessagesRead;
  getMessageMutation(): MessageMutation;
  getSessionTitling(): SessionTitling;
  getCoordinator(): Coordinator;
  getConverterEngine(): ReturnType<typeof getConverterEngine>;
  getFileTypeDetector(): FileTypeDetector;
  /**
   * P1（2026-11-03）：权限管理器（可选注入）。
   *
   * HTTP/CoreAPI 路径此前**没有权限门**（方案 §2 B2：`ToolManager.executeTool` 只做
   * shield + policy，而 `DefaultToolPolicy` 恒 allow）⇒ 本依赖用于把该入口接到
   * **唯一授权入口** `authorizeToolCall`。缺省 ⇒ HTTP 路径 **fail-closed**（不执行）。
   */
  getPermissionManager?: () => unknown;
}

/**
 * 2026-11-07（真机冒烟）：工具级「待审批」在 HTTP 直调路径上曾被当成**成功**。
 *
 * 工具安全闸（bash AST / 白名单 / 沙箱二次校验）返回 `requireApproval: true` 时，
 * 命令**并未执行**；本入口没有审批通道（不会提交 Inbox 卡），若原样回 `success: true`，
 * 调用方（外部集成 / API 调试）会误判"已执行"。这里如实回传 `pendingApproval` +
 * `approvalChannelDown`，与权限层 `ask` 分支的失败关闭口径一致（CS02：只认显式字段）。
 */
export function mapToolExecutionResult(
  toolCall: ToolCallSpec,
  rawResult: unknown,
  executionTime: number
): ToolResult & { success: boolean; data: unknown } {
  const result = rawResult as {
    output?: unknown;
    data?: unknown;
    error?: string | null;
    success?: boolean;
    failureKind?: string | null;
    requireApproval?: boolean;
    approvalReason?: string;
  };
  if (result.requireApproval === true) {
    const reason = result.approvalReason ?? '需要用户确认后执行';
    logger.warn('CoreAPIImpl.executeTool(): 工具要求审批 ⇒ 本次未执行', {
      toolName: toolCall.name,
      approvalReason: reason,
    });
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      success: false,
      data: { pendingApproval: true, approvalChannelDown: true },
      result: null,
      error:
        `工具「${toolCall.name}」需要用户批准，本次调用未执行：${reason}` +
        '（该接口没有审批通道，请改用会话内调用或调整权限档后重试）',
      executionTime,
    };
  }
  const rawError = result.error ?? null;
  return {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    // 2026-12-02（治理复核）：带 `error` 而未显式声明 success 的工具结果按失败处理。
    // 与聊天链路 `toolResultPostProcess.ts` 的判据同源（`error ? 'tool_error' : …`），
    // 避免 HTTP 出口把「只有 error 文案」的失败记成成功（INV-EC-O2）。
    success: result.success ?? !rawError,
    data: result.data ?? null,
    result: result.output ?? null,
    // 2026-12-02（治理复核）：HTTP /v1/tools/:name/execute 此前**丢弃** failureKind
    // ⇒ 外部消费方只能看文案（INV-EC-O2 未覆盖该出口）。此处如实透传；
    // 失败但未归因的（族工具内部校验等）按聊天链路同一兜底归 `tool_error`，不留空归因。
    failureKind: result.failureKind ?? (rawError ? 'tool_error' : null),
    error: rawError,
    executionTime,
  };
}
