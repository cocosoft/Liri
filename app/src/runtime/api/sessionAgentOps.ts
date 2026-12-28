// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * SessionAgentOps —— 工具查询 / 会话 CRUD 与查询 / 代理任务 / 文件类型（拆分自 `CoreAPIImpl`）
 *
 * 2026-10-09（文件规模债拆分，见 `.trae/specs/core-api-impl-split.md` S1）：自 `CoreAPIImpl.ts`
 * **纯搬迁**（只搬不改，CS01）—— 行为与注释逐行保留。`CoreAPIImpl` 侧仅留**薄转发**。
 *
 * 依赖经**惰性 getter**注入（对照 `sessionMessagesRead.ts` / `messageMutation.ts` / `sessionTitling.ts`），
 * 避免构造期求值与循环依赖。
 */

import * as fs from 'fs';
import { isAbsolute } from 'path';
// 多租户 P1：会话归属判定（本地身份恒放行 ⇒ 桌面零行为变更）
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import {
  canAccessSession,
  type SessionOwner,
} from '@openliri/infra/security/identity';
// P0-1（2026-11-05）：会话工作区状态（读时派生；与工具面同一判据/合并口径）
import {
  computeWorkspaceStatus,
  mergeWorkspaceRoots,
  type WorkspaceStatus,
} from '@openliri/infra/utils/toolContract/workspaceRoots';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { resolveBareSessionWorkspace } from '@openliri/infra/environment';
import { resolveWorkModeFromMetadata } from '@openliri/infra/utils/contracts/workMode';
import { handleError, AppError, ErrorCodes } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
// P0-4（2026-11-05）：任务分区消息（PDCA 步骤）不计入用户面计数；
// P1-5（2026-11-05）：计数口径的**单一事实源**在 infra（存储层写元数据时同样调用）
import { computeConversationCounts } from '@openliri/infra/utils/sessionCounts';
import {
  filterTaskPartitionMessages,
  isTaskPartitionMessage,
} from '@openliri/service/runtime/api/messagePartition';
// P1（2026-11-04）：会话级权限模式（UI 第三层写入）的取值域；
// 2026-12-13：会话级审批模式的单一判定（与聊天主链同源）
import {
  resolveSessionApprovalMode,
  type PermissionMode,
} from '@openliri/infra/permission';
import type { TaskStatus as TaskStatusType } from '@openliri/kernel/taskStatus';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session';
import { DataSessionStatus } from '@modules/session/types/session';
import { SessionStatus } from '@modules/session/types/UnifiedSession';
import {
  clearStaleRecoveryMarkers,
  closeOpenTurnForReset,
} from '@modules/session';
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  getConverterEngine,
  FileTypeDetector,
  ConversionResult,
  FileInfo,
  ConversionOptions,
  ToolVisibilityReport,
} from '@modules/tools';
// 注：`resolveToolVisibilityReport` / `isKnownToolCategory` 是 app 层**值**，本文件属 `runtime`（service 层）
// ⇒ 禁止静态值导入（R00-001 分层倒挂），改为 `getToolVisibilityReport()` 内**方法内动态导入**
// （与本仓既有先例同法：`CoreAPIImpl.getToolsPort()` 内的 `await import('@modules/tools')`）。
import type {
  ToolInfo,
  ToolCallSpec,
  ToolResult,
  SessionInfo,
  SessionCreateParams,
  AgentTaskParams,
  AgentProgress,
  AgentResult,
  ConvertFileParams,
} from './CoreAPI';
import type { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
// P1（2026-11-03）：工具授权**唯一入口**（Agent 主链与 HTTP 路径共用）
import {
  authorizeToolCall,
  getEffectivePermissionRole,
  getEffectivePermissionRoles,
  type ToolPermissionPort,
} from '@openliri/infra/permission';
// B2（2026-10-30）：按轮摘要（供轮次导航补齐未加载轮次）
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries';
import type { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import type { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
import type { ToolManager } from '@modules/tools';

const logger = getLogger('runtime:api:CoreAPIImpl');

/** Agent 任务归属判定（与 HTTP 层 isAgentTaskState 同口径，issue #232） */
function isAgentTaskRecord(state: {
  type?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}): boolean {
  return state.metadata?.agentTask === true || state.type === 'local_agent';
}

function countConversationMessages(
  messages: Array<{ role: string }> | undefined
): number {
  return computeConversationCounts(messages).messageCount;
}

/** 统计用户消息数 = 对话轮次 */
function countUserMessages(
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
export type { ToolVisibilityOps } from './sessionAgentOpsSupport';

export interface SessionAgentOpsDeps {
  getToolManager(): ToolManager;
  /** 工具可见性报表依赖（可选：旧调用方/测试不注入时走本地回退） */
  getToolVisibilityOps?: () => Promise<
    import('./sessionAgentOpsSupport').ToolVisibilityOps
  >;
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

export class SessionAgentOps {
  /**
   * 2026-11-09：`过滤空壳会话` 日志的**边沿触发键**。
   * 前端每 ~4s 轮询一次 `listSessions`，稳态下每次都是同一组计数（真机 191/14/177）
   * ⇒ 每次各记一条 INFO，单日 6120 条（约占日志 10%）。改为"计数变化才记"：
   * 保留"会话缺失"排查所需的信号，去掉纯重复噪声。
   */
  private shellFilterLogKey?: string;

  constructor(private readonly deps: SessionAgentOpsDeps) {}

  async listTools(): Promise<ToolInfo[]> {
    const registrations = this.deps.getToolManager().getTools();

    return registrations.map((reg) => ({
      name: reg.definition.name,
      description: reg.definition.description,
      parameters: reg.definition.parameters
        ? Object.fromEntries(
            reg.definition.parameters.map((p) => [
              p.name,
              {
                type: p.type,
                description: p.description,
                required: p.required,
              },
            ])
          )
        : {},
      enabled: reg.definition.enabled ?? true,
    }));
  }

  /**
   * P1（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案`）：**工具可见性报表**（只读）。
   *
   * 解释"某个工具为什么现在不可见"（归档 / 未登记类别 / 不在本任务白名单 / 未进生成物 /
   * 恒保留）；口径与 `filterToolsByTask` **逐条一致**（由 `toolVisibilityReport` 单实现，测试交叉钉死）。
   * 不参与任何执行路径 ⇒ **零行为变更**。
   *
   * ⚠️ 分层：实现体是 app 层的**纯函数** ⇒ 方法内动态导入（见文件顶部注释）。
   * `extraCategories` 来自 HTTP 查询串（字符串），故此处用 `isKnownToolCategory` **校验**：
   * 非合法类别一律丢弃并告警（不把任意字符串塞进白名单 ⇒ 报表不会谎报可见）。
   */
  async getToolVisibilityReport(query?: {
    taskType?: string;
    extraCategories?: readonly string[];
  }): Promise<ToolVisibilityReport[]> {
    const {
      resolveToolVisibilityReport,
      attachToolDescriptions,
      isKnownToolCategory,
      readToolVisibilityOverrides,
      readToolSurfaceProfile,
    } = await import('@modules/tools');
    const raw = query?.extraCategories ?? [];
    const extraCategories = raw.filter(isKnownToolCategory);
    if (extraCategories.length !== raw.length) {
      logger.warn('getToolVisibilityReport() 丢弃了未知类别', {
        requested: raw,
        accepted: extraCategories,
      });
    }
    // C-3b T3（2026-10-18）：附带工具描述 —— 与模型侧 `getToolSchemas()` 同一描述源
    // （`Tool.getInfo().description`，经 `resolveToolParam` 解析）；采集失败不阻断报表。
    const descriptions = new Map<string, string>();
    // 2026-12-02：同时采集**本进程已注册**的工具名（与生成物口径分离）——设置页据此
    // 标注"当前未加载"（如 mcp_tool 在 MCP 未连接时只有名字、没有实例）。
    const loadedNames = new Set<string>();
    // #734：用显式标记区分「采集成功且为空」与「采集失败」；逐工具隔离 getInfo 异常
    let loadedKnown = false;
    try {
      for (const tool of this.deps.getToolManager().getAllTools()) {
        if (typeof tool.name === 'string' && tool.name) {
          loadedNames.add(tool.name);
        }
        try {
          const info = tool.getInfo();
          if (info?.name) loadedNames.add(info.name);
          if (
            info?.name &&
            typeof info.description === 'string' &&
            info.description.trim() !== ''
          ) {
            descriptions.set(info.name, info.description);
          }
        } catch (err) {
          logger.warn(
            'getToolVisibilityReport() 单个工具描述采集失败（跳过该工具）',
            { tool: tool.name, error: String(err) }
          );
        }
      }
      loadedKnown = true;
    } catch (err) {
      logger.warn('getToolVisibilityReport() 工具描述采集失败（报表仍返回）', {
        error: String(err),
      });
    }
    return attachToolDescriptions(
      resolveToolVisibilityReport({
        taskType: query?.taskType,
        extraCategories,
        // P2：报表与覆写**同源**（同一份 `settings.tools` 既驱动判定也驱动展示）；
        // 归一化由 `readToolVisibilityOverrides` 单实现承担（含未知名 / 非法值 / mandatory 的 off）。
        overrides: readToolVisibilityOverrides(),
        // C2（2026-11-21）：报表与真实下发面同源 —— 设置页切到 minimal/full 后，
        // 报表的"可见/隐藏"必须跟着变（否则用户看到的是标准档的解释）。
        surface: readToolSurfaceProfile(),
        // 2026-12-02：运行期实况（采集失败 ⇒ 不传，报表不声称"已/未加载"；空集合也是事实）
        ...(loadedKnown ? { runtimeLoaded: loadedNames } : {}),
      }),
      descriptions
    );
  }

  async getTool(name: string): Promise<ToolInfo | undefined> {
    const reg = this.deps.getToolManager().getTool(name);
    if (!reg) {
      return undefined;
    }

    return {
      name: reg.definition.name,
      description: reg.definition.description,
      parameters: reg.definition.parameters
        ? Object.fromEntries(
            reg.definition.parameters.map((p) => [
              p.name,
              {
                type: p.type,
                description: p.description,
                required: p.required,
              },
            ])
          )
        : {},
      enabled: reg.definition.enabled ?? true,
    };
  }

  /**
   * 执行工具（自 `CoreAPIImpl` 纯搬迁，C3-S1）
   */
  async executeTool(
    sessionId: string,
    toolCall: ToolCallSpec
  ): Promise<ToolResult> {
    const startTime = Date.now();
    logger.info('CoreAPIImpl.executeTool() 入口', {
      toolName: toolCall.name,
      sessionId,
      hasArgs: !!toolCall.arguments,
    });

    try {
      // ── P1（2026-11-03）：HTTP/CoreAPI 路径的**权限门** ──
      // 此前本路径直呼 `ToolManager.executeTool`，不经过任何规则/审批（方案 §2 B2）。
      // 现与 Agent 主链共用**唯一授权入口** `authorizeToolCall`：
      // · 无权限管理器 ⇒ **fail-closed**（不执行，也不伪造审批通道）；
      // · `ask` ⇒ 审批卡已由权限层提交，本次**不执行**，如实回传「等待批准」；
      // · `deny` ⇒ 拒绝，附结构化依据（LRO-07 口径）。
      const permissionManager = this.deps.getPermissionManager?.();
      if (!permissionManager) {
        logger.warn(
          'CoreAPIImpl.executeTool(): 权限管理器未注入 ⇒ fail-closed 拒绝执行',
          { toolName: toolCall.name, sessionId }
        );
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: null,
          error:
            '权限检查不可用（权限管理器未注入）：本次调用未执行。' +
            '请先初始化权限子系统后重试。',
          // 2026-12-02（治理复核）：未执行必须有明确归因；权限子系统缺失属环境不可用。
          failureKind: 'env_unavailable',
          executionTime: Date.now() - startTime,
        };
      }

      // F3（2026-11-22）：解析**已注册工具对象**（`getInner().getTool` 内含别名解析）——
      // 授权层据此按声明式派生风险，并以真名匹配 `tool_rules`（此前只传字符串名 ⇒
      // 别名调用绕过按真名配置的 deny / ask，风险退回名字启发式）。
      const registeredTool = this.deps
        .getToolManager()
        .getInner()
        .getTool(toolCall.name);
      // 2026-12-02（治理复核）：**先校验必填参数，再授权**。
      // 缺参调用注定失败（`ToolManager.executeTool` 随后会拒绝）⇒ 不应先向用户发审批卡。
      // 真机实测：`bash {}` 经本入口会留下「待批准」卡，批准后仍因缺参失败（审批噪音）。
      const inputFailure = this.deps
        .getToolManager()
        .getInner()
        .validateToolInput(toolCall.name, toolCall.arguments);
      if (inputFailure) {
        logger.warn(
          'CoreAPIImpl.executeTool(): 缺少必填参数 ⇒ 不进入审批/执行',
          {
            toolName: toolCall.name,
            sessionId,
          }
        );
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: null,
          error: inputFailure.error ?? '缺少必填参数，本次调用未执行',
          failureKind: inputFailure.failureKind ?? 'tool_error',
          executionTime: Date.now() - startTime,
        };
      }
      // 2026-12-13：授权口径与聊天主链**同源**（`resolveSessionApprovalMode`，单一判定）。
      // 此前本入口既没有 `approvalMode`（本地会话缺省的 `auto-local` 永不生效），也没有把
      // **实际写盘基准**纳入边界 ⇒ 同一会话在聊天链与 HTTP 直调链上两种结果
      //（真机 `session_mxllit2mf23deaa552` 排查结论）。
      const session = this.deps.getSessionManager().getSession(sessionId);
      const metadata = session?.metadata as Record<string, unknown> | undefined;
      const workMode = resolveWorkModeFromMetadata(metadata);
      const approvalMode = resolveSessionApprovalMode({
        declared: metadata?.approvalMode,
        sessionType: (session as { type?: unknown } | undefined)?.type,
        metaSessionType: metadata?.sessionType,
      });
      // 2026-12-13（用户裁定）：相对路径基准与聊天主链**一致** —— 会话工作区优先，
      // 裸会话按 `resolveBareSessionWorkspace` 回落（开发版=项目根，编译版=会话目录），
      // 不再落到 `resolveOutputDir()`（此前同一会话：聊天写到工作区、HTTP 直调写到 output 目录）。
      // 授权边界与实际写盘基准（下面的 `options.cwd`）同源。
      const declaredRoots = resolveWorkspaceStatus(metadata).roots;
      const executionCwd =
        declaredRoots[0] ?? resolveBareSessionWorkspace(sessionId);
      const workspaceRoots =
        declaredRoots.length > 0 ? declaredRoots : [executionCwd];
      const authorization = await authorizeToolCall(
        permissionManager as ToolPermissionPort,
        {
          toolName: registeredTool?.name ?? toolCall.name,
          args: (toolCall.arguments as Record<string, unknown>) ?? {},
          // 多租户 P0（2026-11-03 收敛）：角色显式取自请求作用域，无作用域 ⇒ 无角色
          context: {
            sessionId,
            ...(registeredTool ? { tool: registeredTool } : {}),
            // 2026-11-11：身份位与聊天主链同源（本地=admin；用户级 RBAC 依赖 userId）
            userId: getRequestPrincipal().userId,
            userRole: getEffectivePermissionRole() ?? undefined,
            // P2-6（2026-11-11）：RBAC 按角色并集判定（多角色用户全部绑定生效）
            userRoles: getEffectivePermissionRoles(),
            // 会话级审批模式（与聊天链同一函数：本地会话缺省 auto-local，渠道/无人值守 ask）
            approvalMode,
            ...(workMode ? { workMode } : {}),
            workspacePath: workspaceRoots[0],
            workspaceRoots,
          },
        }
      );
      if (!authorization.allowed) {
        if (authorization.kind === 'ask') {
          logger.warn('CoreAPIImpl.executeTool(): 需要审批 ⇒ 本次不执行', {
            toolName: toolCall.name,
            sessionId,
            submittedToInbox: authorization.submittedToInbox,
            inboxItemId: authorization.inboxItemId,
          });
          return {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            // 2026-12-02（治理复核）：未执行 ⇒ 显式 success=false（此前缺该字段，
            // 消费方按 `error` 猜测；与成功/异常路径的 DTO 口径保持一致）。
            success: false,
            data: null,
            result: {
              pendingApproval: true,
              ...(authorization.inboxItemId
                ? { inboxItemId: authorization.inboxItemId }
                : {}),
              ...(authorization.submittedToInbox
                ? {}
                : { approvalChannelDown: true }),
            },
            error:
              `工具「${toolCall.name}」需要用户批准，本次调用未执行：${authorization.reason}` +
              (authorization.submittedToInbox
                ? '（审批卡已提交，批准后请重新发起调用）'
                : '（审批通道不可用，本次调用未排队）'),
            // F28（2026-11-22）：机器可读拦截码
            metadata: { reason: 'permission_ask' },
            executionTime: Date.now() - startTime,
          };
        }
        logger.warn('CoreAPIImpl.executeTool(): 权限拒绝 ⇒ 本次不执行', {
          toolName: toolCall.name,
          sessionId,
          reason: authorization.reason,
        });
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: false,
          data: null,
          result: authorization.denyInfo
            ? { permissionDeny: authorization.denyInfo }
            : null,
          error: `Permission denied: ${authorization.reason}`,
          metadata: { reason: 'permission_denied' },
          // 2026-12-02（治理复核）：拒绝是失败，必须有机器可读归因（INV-EC-O2）。
          failureKind: 'permission_denied',
          executionTime: Date.now() - startTime,
        };
      }

      const rawResult = await this.deps
        .getToolManager()
        .executeTool(
          toolCall.name,
          toolCall.arguments as Record<string, unknown>,
          {
            sessionId,
            policyContext: {
              permissionAuthorized: true,
              ...(workMode ? { workMode } : {}),
            },
            // 与授权边界同源：工具相对路径基准 = 会话工作区（裸会话按运行形态回落）
            options: { cwd: executionCwd },
          }
        );
      const response = mapToolExecutionResult(
        toolCall,
        rawResult,
        Date.now() - startTime
      );
      logger.info('CoreAPIImpl.executeTool() 出口', {
        toolName: toolCall.name,
        success: response.success,
        hasData: !!response.data,
        error: response.error,
        executionTime: response.executionTime,
      });
      return response;
    } catch (error) {
      const errorResponse = {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        success: false,
        data: null,
        result: null,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
      };
      handleError(error, {
        module: 'runtime:api',
        action: 'executeTool执行异常',
        context: {
          toolName: toolCall.name,
          executionTime: errorResponse.executionTime,
        },
      });
      return errorResponse;
    }
  }

  async createSession(params?: SessionCreateParams): Promise<SessionInfo> {
    const session = await this.deps.getChatManager().createSession({
      ...(params?.id ? { id: params.id } : {}),
      title: params?.title || 'New Session',
      tags: params?.tags,
      mode: params?.mode,
      metadata: params?.metadata,
    });

    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: countConversationMessages(session.messages),
      roundCount: countUserMessages(session.messages),
      metadata: session.metadata,
    };
  }

  /**
   * D3（2026-08-24）：事件级 fork——委托 ChatManager → SessionGateway.forkSession
   *
   * 子会话刚创建（messages.jsonl 为空），messageCount/roundCount 置 0；
   * 历史对话以事件前缀保留（[1..boundary]，seq 不变），血缘在 session.metadata。
   */
  async forkSession(
    sourceId: string,
    options: {
      boundary?: number;
      childTitle?: string;
      childId?: string;
      truncateBeforeMessageId?: string;
      sideChat?: boolean;
    } = {}
  ): Promise<{
    success: boolean;
    session?: SessionInfo;
    boundary?: number;
    copied?: number;
    error?: string;
  }> {
    const result = await this.deps
      .getChatManager()
      .forkSession(sourceId, options);
    if (!result.success || !result.session) {
      return {
        success: result.success,
        boundary: result.boundary,
        copied: result.copied,
        error: result.error,
      };
    }
    const s = result.session;
    return {
      success: true,
      session: {
        id: s.id,
        title: s.title,
        createdAt: new Date(s.createdAt),
        updatedAt: new Date(s.updatedAt),
        messageCount: 0,
        roundCount: 0,
        // UnifiedSession.metadata（SessionMetadata）展开为可序列化对象
        metadata: { ...(s.metadata as Record<string, unknown>) },
      },
      boundary: result.boundary,
      copied: result.copied,
    };
  }

  async getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<SessionInfo | undefined> {
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (!session) {
      return undefined;
    }
    // TB-14（2026-09-24）：同 getCurrentSession——`sessionManager` 的 `chatSessions` 是
    // **进程内存 Map**，对跨进程/跨实例的软删除一无所知，会把幽灵会话当有效返回
    //（实测复验第 6 步：删除后 `GET /v1/sessions/:id` 仍 200）。故返回前校验持久层
    // 是否仍存在（存储层已按磁盘目录回查，见 FileSystemUnifiedStorage.getSession）。
    const persisted = await this.deps
      .getChatManager()
      .getSessionGateway()
      .getSession(sessionId);
    if (!persisted) {
      logger.info('getSession:会话已不存在于持久层,按不存在返回', {
        sessionId,
      });
      return undefined;
    }

    let counts = {
      messageCount: persisted.metadata.messageCount ?? 0,
      roundCount: persisted.metadata.roundCount ?? 0,
    };
    if (options?.skipMessageCounts !== true) {
      // P1-5（2026-11-05）：计数以**持久层消息**为准 —— 内存 `chatSessions[].messages`
      // 对未加载/已卸载的会话只持有切片（实测 messageCount=7 vs /messages=698）。
      let persistedMessages: Array<{ role: string }> | undefined;
      try {
        const read = await this.deps
          .getSessionMessagesRead()
          .getSessionMessages(sessionId);
        persistedMessages = read.messages;
      } catch (err) {
        // @ignore-catch — 读持久层失败不应影响会话详情本身；计数回退内存并留痕
        logger.warn('getSession:读取持久层消息失败，计数回退内存', {
          sessionId,
          error: String(err),
        });
      }
      counts = resolveSessionCounts({
        persistedMessages,
        // P0-4：内存回退同样排除任务分区消息（与读接口/UI 口径一致）
        memoryMessages: filterTaskPartitionMessages(session.messages),
        metadataRoundCount: session.metadata.roundCount,
      });

      // P1-5（2026-11-05）：把**事件派生**计数回写持久层。
      // 投影（`messages.jsonl`）可能落后事件日志 1–2 条（真机 35 个会话中 7 个），而详情以事件
      // 派生为准 ⇒ 打开会话即校正 `metadata.messageCount/roundCount`，列表（读持久层）随之一致。
      // 不计入 `updatedAt`：「打开会话」不是内容更新。
      if (
        persisted.metadata.messageCount !== counts.messageCount ||
        persisted.metadata.roundCount !== counts.roundCount
      ) {
        persisted.metadata = {
          ...persisted.metadata,
          messageCount: counts.messageCount,
          roundCount: counts.roundCount,
        };
        try {
          await this.deps
            .getChatManager()
            .getSessionGateway()
            .updateSession(persisted);
        } catch (err) {
          /* @ignore-catch — 校正失败不影响详情返回（下次打开会再校正） */
          logger.warn('会话计数回写持久层失败（非致命）', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: counts.messageCount,
      roundCount: counts.roundCount,
      source: this.resolveSessionSource(session),
      // #23：状态取持久层（与列表同口径）
      status: persisted.status,
      metadata: session.metadata,
      // P0-1（2026-11-05）：工作区是否已失效（读时派生，不落库）——
      // 让前端在**发消息前**就能提示，而不是等首次工具调用报「越界 / ENOENT」。
      workspaceStatus: resolveWorkspaceStatus(session.metadata),
    };
  }

  async getSessionMessages(
    sessionId: string,
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
      includeTaskMessages?: boolean;
    }
  ): Promise<{
    messages: Array<{
      id: string;
      role: string;
      content: string;
      timestamp: number;
      tool_calls?: Array<Record<string, unknown>>;
      blocks?: Array<Record<string, unknown>>;
      /** 排序键 + 前端分页游标（首事件 seq，H1） */
      firstEventSeq?: number;
      /** 末事件 seq（版本/墓碑口径；前端仅在缺首键时兜底） */
      lastEventSeq?: number;
    }>;
    hasMore: boolean;
    nextCursor?: string;
    backwardsCursor?: string;
    projectionRevision?: string;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionMessages(sessionId, query);
  }

  async verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .verifySessionDerivation(sessionId);
  }

  /** B2（2026-10-30）：整会话按轮摘要（绝对轮号）—— 轮次导航一次请求补齐未加载轮次 */
  async getSessionRoundSummaries(
    sessionId: string,
    query?: { limit?: number }
  ): Promise<SessionRoundSummariesResult> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionRoundSummaries(sessionId, query);
  }

  async getSessionEvents(
    sessionId: string,
    query?: {
      fromSeq?: number;
      toSeq?: number;
      /**
       * 向前补页（P1-1，2026-09-22）：只取 `seq < beforeSeq` 的事件，返回其中
       * **紧邻该点之前**的一页（至多 `limit` 条）。与 `fromSeq` 互斥优先。
       */
      beforeSeq?: number;
      types?: Array<string>;
      limit?: number;
      recent?: boolean;
    }
  ): Promise<{
    events: Array<LiriEvent>;
    tailSeq: number;
    /** 更早方向是否还有事件（向前补页用；与 `hasMore` 对称） */
    hasEarlier: boolean;
    hasMore: boolean;
    liveTurnSnapshot?: import('@modules/session').LiveTurnSnapshot | null;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionEvents(sessionId, query);
  }

  /**
   * 2026-11-11：**立即复位**「启动期被崩溃恢复判 failed_stale」的会话（维护入口）。
   *
   * 启动期强杀留下的 `crashRecovery=failed_stale` 只有在会话下次被使用时才自愈；
   * 本方法提供显式入口：清恢复标记 + 内存状态 ERROR→ACTIVE（判据与
   * `clearStaleRecoveryMarkers` 同源，真实业务失败不受影响）。
   *
   * 2026-11-25 补：复位同时把残留的**未闭合轮次**以非合成 `turn/end` 正式闭合
   * （见 `ChatManager.closeOpenTurnsForReset`）——否则崩溃恢复补的 `synthetic` closer
   * 仍被探针判为"未闭合"，下次硬重启会把会话再标回 `failed_stale`（复位不持久）。
   */
  async recoverStaleSession(sessionId: string): Promise<boolean> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    const cleared = await clearStaleRecoveryMarkers(
      gateway.getStorage(),
      sessionId
    );
    // 2026-11-25：复位要**持久** —— 崩溃恢复补的 closer 带 `synthetic: true`，探针仍判
    // 该轮未闭合 ⇒ 只清标记会在下次硬重启被再次判 stale。
    // 因此无论本次是否清到标记，都把残留未闭合轮次正式闭合（**非合成** `turn/end`）：
    // 幂等（无未闭合轮次 ⇒ 0），在飞轮次由存储层跳过（不给正在跑的轮次伪造收尾）。
    const chat = this.deps.getChatManager();
    let closed = 0;
    // 在飞会话不伪造收尾（正在跑的轮次由运行态自己写真实 turn/end）
    if (!chat.isSessionStreaming(sessionId)) {
      closed = await closeOpenTurnForReset({
        sessionId,
        getTailSeq: () => chat.getStreamTailSeq(sessionId),
        read: (query) => chat.readSessionEvents(sessionId, query),
        append: (event) => chat.appendStreamEvent(sessionId, event),
      });
    }
    if (closed > 0) {
      logger.info('会话复位：已正式闭合未完成轮次（reset_by_user）', {
        sessionId,
        closed,
      });
    }
    // 状态收敛：崩溃恢复写下的两种落败态都回 `active`
    // （`clearStaleRecoveryMarkers` 只把 failed_stale+ERROR 复位；`recovered_paused` 需在此收口，
    //  否则"轮次已正式闭合"的会话仍挂"已暂停"徽标）
    const stored = await gateway.getSession(sessionId);
    if (
      stored &&
      (stored.status === SessionStatus.PAUSED ||
        stored.status === SessionStatus.ERROR)
    ) {
      await gateway.updateSession(
        { ...stored, status: SessionStatus.ACTIVE },
        // 维护类写入：会话只是被打开/复位，不等于产生新活动
        { touch: false }
      );
    }
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (session) {
      const metadata = session.metadata as Record<string, unknown> | undefined;
      if (metadata?.crashRecovery !== undefined) {
        delete metadata.crashRecovery;
        delete metadata.crashedAt;
        delete metadata.lastActivityBeforeCrash;
      }
      if (
        session.state === DataSessionStatus.ERROR ||
        session.state === DataSessionStatus.PAUSED
      ) {
        session.state = DataSessionStatus.ACTIVE;
      }
      this.deps.getSessionManager().updateSession?.(session);
    }
    return cleared;
  }

  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: { content?: string; hiddenBlockIds?: string[] }
  ): Promise<void> {
    return this.deps
      .getMessageMutation()
      .updateMessageBlocks(sessionId, messageId, blocks, text, override);
  }

  /**
   * 删除单条消息（软删除）
   */
  async deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ success: boolean; messages: Array<Record<string, unknown>> }> {
    return this.deps.getMessageMutation().deleteMessage(sessionId, messageId);
  }

  /**
   * 截断消息（回退到指定消息之前）
   */
  async truncateMessages(
    sessionId: string,
    beforeMessageId: string
  ): Promise<{
    success: boolean;
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    deletedMessageIds: string[];
    undoResults: Array<{ roundId: number; success: boolean; error?: string }>;
  }> {
    return this.deps
      .getMessageMutation()
      .truncateMessages(sessionId, beforeMessageId);
  }

  /**
   * 从会话对象解析来源渠道标识
   *
   * 优先级：
   * 1. session.metadata.channel（新创建的会话会在 metadata 中存储 channel）
   * 2. 从 session ID 前缀推断（兼容旧会话）
   * 3. 兜底返回 'web'（Web/Tauri 客户端等未显式标注来源的会话）
   */
  private resolveSessionSource(
    session: import('@modules/session/types/session').ChatSession
  ): string {
    // 优先从 metadata.channel 获取
    const channel = session.metadata?.channel as string | undefined;
    if (channel) return channel;

    // 从 session ID 前缀推断（兼容 QQ 等渠道创建的历史会话）
    const id = session.id;
    if (
      typeof id === 'string' &&
      (id.startsWith('c2c:') || id.startsWith('group:'))
    ) {
      return 'qq';
    }

    // 兜底：Web/Tauri 客户端发起的会话统一标记为 web
    return 'web';
  }

  async listSessions(): Promise<SessionInfo[]> {
    const all = this.deps.getSessionManager().getSessions();
    // TB-14（2026-09-24）：同 getSession——列表侧也须过滤"磁盘目录已消失"的幽灵会话
    //（跨进程/跨实例软删除，`chatSessions` 内存 Map 未同步；实测复验第 5 步删除后仍列出）。
    // 2026-11-09（批量查询）：一次存储层列表替代 N 次 `getSession`——原实现对每个会话逐个
    // 回查磁盘（191 会话 × 1~2 次 `existsSync`），而前端每 ~4s 轮询一次列表。存储层
    // `listSessions` 已改为批量目录快照，且同样会摘除幽灵会话（TB-14 自愈语义不变）。
    // `includeTemporary: true`：`getSession` 不过滤临时会话，此处保持一致。
    const gateway = this.deps.getChatManager().getSessionGateway();
    const persistedById = new Map(
      (await gateway.listSessions({ includeTemporary: true })).map((p) => [
        p.id,
        p,
      ])
    );
    // #23（2026-10-30）：同一次持久层回查顺带取出**磁盘状态**——列表此前只投影内存
    // `session.state`（`mapSessionStatusToState` 对 `error` 无映射 ⇒ 出错会话显示成正常）。
    // 状态是**持久事实**，故以持久层为准（`persistedById.get(id).status`），缺失才回退内存态。
    const persistedSessions = all.filter((s) => persistedById.has(s.id));
    // SESS-10（2026-12-20）：临时会话不入历史列表 —— 与 `SessionGateway.listSessions()`
    // 默认过滤 / `LiteSessionLister` 同口径；此前这里用 includeTemporary:true 放行，
    // 新建临时会话立刻出现在侧栏历史列表（重启后才消失）。
    const sessions = persistedSessions.filter(
      (s) =>
        (
          persistedById.get(s.id)?.metadata as
            | { temporary?: unknown }
            | undefined
        )?.temporary !== true
    );
    const persistedStatus = new Map<string, string | undefined>();
    all.forEach((s) =>
      persistedStatus.set(s.id, persistedById.get(s.id)?.status)
    );
    // P1-5（2026-11-05）：计数取**持久层 metadata**（存储层写消息时维护），
    // 而不是内存 `ChatSession.metadata`——后者是启动期加载的快照，可能早于后台补齐/
    // 后续写入（真机实测：磁盘 36/18，内存 36/16）。
    const persistedCountsMeta = new Map<string, Record<string, unknown>>();
    all.forEach((s) => {
      persistedCountsMeta.set(
        s.id,
        (persistedById.get(s.id)?.metadata as
          | Record<string, unknown>
          | undefined) ?? {}
      );
    });
    // 多租户 P1：`getSessions()` 是**进程级内存 Map**（含其他身份的会话）⇒
    // 非本地身份再按归属过滤一次（本地身份不过滤，零行为变更）。
    const principal = getRequestPrincipal();
    const visible = sessions.filter((s) =>
      canAccessSession(
        (s.metadata as { owner?: SessionOwner } | undefined)?.owner,
        principal
      )
    );
    const ghostCount = all.length - persistedSessions.length;
    if (ghostCount > 0) {
      logger.info('listSessions:已过滤磁盘不存在的幽灵会话', {
        ghostCount,
        total: all.length,
      });
    }

    let filteredCount = 0;
    const result = visible
      // 过滤空壳会话：崩溃残留，有 session.json 但无消息
      .filter((session) => {
        const msgCount = countConversationMessages(session.messages);
        if (msgCount > 0) return true;
        // 有消息的会话一定保留；无消息但有崩溃标记的是空壳，过滤掉
        const crashRecovery = (
          session.metadata as Record<string, unknown> | undefined
        )?.crashRecovery;
        const keep = !crashRecovery;
        if (!keep) filteredCount += 1;
        return keep;
      })
      .map((session) => {
        // P0-4（2026-11-05）：任务分区消息（PDCA 步骤）不计入用户面消息数/轮次
        const visibleMessages = session.messages.filter(
          (m) => !isTaskPartitionMessage(m)
        );
        // P1-5（2026-11-05）：**优先取持久化计数**（存储层写/删消息时维护；取持久层而非内存
        // 快照）—— 内存数组对未打开/已卸载会话只是切片，按它计数会偏小甚至为 0（真机 7 vs 698）。
        const metadata = persistedCountsMeta.get(session.id);
        const persistedMessageCount =
          typeof metadata?.messageCount === 'number'
            ? metadata.messageCount
            : undefined;
        const persistedRoundCount =
          typeof metadata?.roundCount === 'number'
            ? metadata.roundCount
            : undefined;
        const fallbackCounts = computeConversationCounts(visibleMessages);
        return {
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messageCount: persistedMessageCount ?? fallbackCounts.messageCount,
          roundCount: persistedRoundCount ?? fallbackCounts.roundCount,
          source: this.resolveSessionSource(session),
          // 持久层权威；`persistedById` 缺失（已过滤）时不会走到这里
          status: persistedStatus.get(session.id) ?? session.state,
          metadata: session.metadata,
        };
      });
    // P2-2：记录空壳会话被过滤条数，便于排查"会话缺失"类问题（总数 vs 返回数对不上）
    // 2026-11-09：改为边沿触发（计数变化才记），避免轮询路径每 4s 重复刷同一条 INFO。
    if (filteredCount > 0) {
      const logKey = `${visible.length}/${filteredCount}/${result.length}`;
      if (logKey !== this.shellFilterLogKey) {
        this.shellFilterLogKey = logKey;
        logger.info('listSessions:过滤空壳会话', {
          total: visible.length,
          filteredCount,
          returned: result.length,
        });
      }
    } else {
      // 归零后清空，下次再出现空壳仍会记一条（不吞掉真实状态跃迁）
      this.shellFilterLogKey = undefined;
    }
    return result;
  }

  /**
   * 全文搜索消息（FTS5 倒排索引）
   * 2026-09-18：全局搜索"搜不到历史消息"根因是前端只做会话标题
   * 客户端过滤、从未接入后端消息全文搜索；此方法暴露 FTS 能力。
   */
  async searchMessagesFTS(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<
    Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>
  > {
    return (
      await this.searchMessagesFTSWithMeta(query, limit, allowedSessionIds)
    ).results;
  }

  /**
   * 全文搜索消息（带元信息）
   *
   * 2026-12-07：返回 `skippedShards` / `timedOut`，供 HTTP 层与 UI 如实提示部分结果。
   */
  async searchMessagesFTSWithMeta(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<{
    results: Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>;
    meta: { skippedShards: number; timedOut: boolean };
  }> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    // N-66：`allowedSessionIds` 由调用方（HTTP handler 按 moduleType 算好）下推，
    // 谓词在 FTS 引擎内生效 ⇒ 见 SessionGateway.searchMessagesFTS 的说明
    const { results, meta } = await gateway.searchMessagesFTSWithMeta(
      query,
      undefined,
      limit ?? 10,
      allowedSessionIds
    );
    return {
      results: results.map((r) => ({
        id: r.document.id,
        sessionId: (r.document.metadata as Record<string, unknown> | undefined)
          ?.sessionId as string | undefined,
        // 2026-12-07：返回裸消息 id，供前端全局搜索点击后滚动定位到命中消息
        messageId: (r.document.metadata as Record<string, unknown> | undefined)
          ?.messageId as string | undefined,
        title: r.document.title,
        content: r.document.content,
        snippet: r.snippet,
        score: r.score,
        timestamp: r.document.timestamp,
      })),
      meta,
    };
  }

  /** 轻量列出会话元数据 — 只读文件头 64KB，不加载完整会话（P2：含作用域字段） */
  async listLiteSessions(): Promise<LiteSessionSummary[]> {
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (
        gateway &&
        'listLiteSessions' in (gateway as unknown as Record<string, unknown>)
      ) {
        return (
          gateway as unknown as {
            listLiteSessions: () => Promise<LiteSessionSummary[]>;
          }
        ).listLiteSessions();
      }
    } catch (_err) {
      // 降级到内存列表
    }
    // 降级：内存列表
    return this.deps
      .getSessionManager()
      .getSessions()
      .map((s) => {
        const md = (s.metadata ?? {}) as Record<string, unknown>;
        return {
          id: s.id,
          title: s.title,
          status: s.state,
          updatedAt: s.updatedAt?.toISOString(),
          moduleType: md.moduleType != null ? String(md.moduleType) : undefined,
          projectId: md.projectId != null ? String(md.projectId) : undefined,
        };
      });
  }

  async deleteSession(sessionId: string): Promise<void> {
    // 多租户 P1：跨身份删除**直接拒绝**（不落任何删除动作）——
    // `chatSessions` 是进程级共享 Map，若不拦，B 的请求会把 A 的内存会话删掉。
    // SESS-11（2026-12-20）：拒绝必须抛 404（与「不存在」同响应，不泄露存在性），
    // 不再静默 return —— 此前 handler 照常返回 200 `{success:true}` 并广播 `session:deleted`。
    const principal = getRequestPrincipal();
    const target = this.deps.getSessionManager().getSession(sessionId);
    let owner: SessionOwner | undefined;
    if (target) {
      owner = (target.metadata as { owner?: SessionOwner } | undefined)?.owner;
    } else {
      // 冷会话不在内存：同样要校验持久层归属（此前漏检 ⇒ 可跨身份删磁盘会话）
      const stored = await this.deps
        .getChatManager()
        .getSessionGateway()
        .getSession(sessionId);
      owner = (stored?.metadata as { owner?: SessionOwner } | undefined)?.owner;
      if (!stored) {
        // 不存在：保持幂等删除（走既有删除路径即可）
        await this.deps.getChatManager().deleteSession(sessionId);
        this.deps.getSessionTitling().deleteTracker(sessionId);
        return;
      }
    }
    if (!canAccessSession(owner, principal)) {
      logger.warn('deleteSession:拒绝跨身份删除', { sessionId });
      const notFound = AppError.fromCode(ErrorCodes.ENTITY_NOT_FOUND, {
        context: { sessionId },
      });
      (notFound as unknown as Record<string, unknown>).statusCode = 404;
      throw notFound;
    }
    // 走 ChatManager 完整删除路径（持久化删除会话 + 联动清理检查点）；
    // 原实现走 sessionManager(轻量 adapter) 仅删内存，导致磁盘会话与检查点残留
    await this.deps.getChatManager().deleteSession(sessionId);
    // D-LIFE（2026-09-17）：会话删除 → 释放其执行阶段追踪器（防 per-session Map 永久驻留）
    // B4（2026-10-05）：Map 随 C17 外迁 ⇒ 经模块方法删除。
    this.deps.getSessionTitling().deleteTracker(sessionId);
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    // moduleType 可选：仅清空指定模块会话（防其他调用方误删项目会话）
    await this.deps.getChatManager().clearAllSessions(moduleType);
    // D-LIFE（2026-09-17）：清空会话 → 同步释放全部执行阶段追踪器
    // B4（2026-10-05）：Map 随 C17 外迁 ⇒ 经模块方法清空。
    this.deps.getSessionTitling().clearTrackers();
  }

  async listSessionTrash(): Promise<
    Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
      title?: string;
      messageCount?: number;
    }>
  > {
    return this.deps.getChatManager().getSessionGateway().listTrashSessions();
  }

  async restoreSessionFromTrash(
    sessionId: string,
    trashId?: string
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reason?: 'not_found' | 'already_exists' | 'invalid';
  }> {
    return this.deps
      .getChatManager()
      .getSessionGateway()
      .restoreTrashSession(sessionId, trashId);
  }

  async switchSession(sessionId: string): Promise<void> {
    // 2026-09-25（附带发现 8 根因）：原写法 `this.chatManager.switchSession(sessionId);`
    // **既不 await 也不 catch** ⇒ 两个后果：① 该 promise 的 rejection 无人消费，泄漏为全局
    // `unhandledRejection`（曾产生 37 份崩溃转储）；② **`await coreAPI.switchSession()` 的调用方
    // （如 `session-handlers.ts` 的 HTTP 处理器）立刻拿到 `undefined`**，导致"切到不存在会话"
    // **返回成功而非设计中的 404**，前端 P2-3 的跳转/清空分支从未生效。
    // 必须**传播**该 promise（`return`），让 404 语义与拒绝归属都回到调用方。
    return this.deps.getChatManager().switchSession(sessionId);
  }

  /**
   * P2-5 修复：压缩会话 — 委托 ChatManager 正式 API。
   * 原实现经 coreAPI.sessionGateway 取门面（CoreAPIImpl 无此属性）恒 undefined
   * → 恒 501，前端右键"压缩会话"无任何反应。
   */
  async compactSession(sessionId: string): Promise<unknown> {
    return this.deps.getChatManager().compactSession(sessionId);
  }

  /**
   * 修剪（清理过期/超出保留策略的会话）— 委托 ChatManager 正式 API。
   * 原 handlePruneSession 反射 coreAPI.sessionGateway.pruneNow 恒 501（与 P2-5 同根因）。
   */
  async pruneSessions(): Promise<unknown> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    return gateway.pruneNow();
  }

  /**
   * 重命名会话标题（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP/命令/测试消费者）
   */
  async renameSession(
    sessionId: string,
    title: string,
    source: 'user' | 'ai' = 'user'
  ): Promise<void> {
    return this.deps
      .getSessionTitling()
      .renameSession(sessionId, title, source);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：设置占位标题（实现已外迁 `sessionTitling.ts`；测试消费者）
   */
  async setPreliminaryTitle(sessionId: string, title: string): Promise<void> {
    return this.deps.getSessionTitling().setPreliminaryTitle(sessionId, title);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：是否需要生成/精化标题
   * （实现已外迁 `sessionTitling.ts`；测试消费者经实例方法调用形态访问宿主）
   */
  shouldAutoTitle(sessionId: string): boolean {
    return this.deps.getSessionTitling().shouldAutoTitle(sessionId);
  }

  /**
   * 更新会话元数据（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async updateSessionMeta(
    sessionId: string,
    meta: {
      model?: string;
      workspaceId?: string;
      providerId?: string;
      tasksOverride?: Record<string, string>;
      pinned?: boolean;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入） */
      workMode?: 'plan' | 'do';
      /** B1（2026-11-09）：会话自主度（`demand` = 许愿式；缺省 === interactive） */
      autonomy?: 'interactive' | 'demand';
      /** P4b（2026-10-16）：会话级工具 profile 能力标签（`media` / `coding` 等）⇒ 追加对应工具类别 */
      toolProfile?: string[];
      /** PR-3（2026-10-23）：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
      approvalMode?: 'ask' | 'auto-local';
      /** P1（2026-11-04）：会话级权限模式（UI 第三层；`null` ⇒ 跟随进程默认档） */
      permissionMode?: PermissionMode | null;
      /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入） */
      sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';
      /** §九（2026-11-03）：项目重新定位时同步会话工作区（绝对路径）；`null` = 清除会话覆盖 */
      workspacePath?: string | null;
      lastReadSeq?: number;
      lastReadAt?: number;
      archivedAt?: string | null;
      section?: string | null;
      expectedMetadataRevision?: number;
      attachments?:
        | import('@modules/session/kernel/SessionAttachments').SessionAttachment[]
        | null;
      autoResumeMode?: 'resume' | 'ask' | 'off';
      autoResumeAttempts?: number;
      autoResumeLastAttemptAt?: number;
      autoResumeSettled?: boolean;
    }
  ): Promise<void> {
    return this.deps.getSessionTitling().updateSessionMeta(sessionId, meta);
  }

  /**
   * 生成会话标题（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null> {
    return this.deps
      .getSessionTitling()
      .generateSessionTitle(sessionId, userMessage, assistantResponse);
  }

  async getCurrentSession(): Promise<SessionInfo | undefined> {
    const session = this.deps.getSessionManager().getCurrentSession();
    if (!session) {
      return undefined;
    }
    // TB-14（2026-09-24）：当前会话指针是**进程内存**字段，删除只在"执行删除的那个进程"内
    // 复位。因此当会话被**另一个进程/实例**（如 CLI 命令）删除后，本进程的指针仍指向它，
    // 直接返回会把"幽灵 id"暴露给前端（前端据"id 不在会话列表中"告警并回退）。
    // 故返回前校验持久层是否仍存在，失效则视为无当前会话——语义与 switchSession 的
    // P2-3（切换不存在的会话抛 404，不静默重建）一致，复用既有 gateway 句柄，不新增依赖。
    const gateway = this.deps.getChatManager().getSessionGateway();
    const persisted = await gateway.getSession(session.id);
    if (!persisted) {
      logger.info(
        'getCurrentSession:当前会话已不存在于持久层,按无当前会话返回',
        {
          sessionId: session.id,
        }
      );
      return undefined;
    }
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: countConversationMessages(session.messages),
      roundCount: countUserMessages(session.messages),
      // #23：状态取持久层（与列表同口径）
      status: persisted.status,
      metadata: session.metadata,
    };
  }

  async executeAgentTask(params: AgentTaskParams): Promise<AgentResult> {
    const startTime = Date.now();
    // 2026-12-03（Agent 治理 P0-2）：默认执行策略由「Agent 高级」页写入，
    // 未显式指定 subagentType 时使用；未配置则沿用 Coordinator 的默认值。
    const { configManager } = await import('@openliri/infra/config');
    const configuredStrategy = configManager.getConfigValue(
      'agent.defaultStrategy'
    );
    const subagentType =
      params.subagentType ??
      (typeof configuredStrategy === 'string' && configuredStrategy.trim()
        ? configuredStrategy.trim()
        : undefined);

    const taskDescription = params.description || params.prompt || 'Agent 任务';
    // AgentTool.validateInput 限制 description <= 100；持久化仍保留完整展示名。
    const toolDescription =
      taskDescription.length > 100
        ? taskDescription.slice(0, 100)
        : taskDescription;
    const priorityWeight =
      params.priority === 'high'
        ? 3
        : params.priority === 'medium'
          ? 2
          : params.priority === 'low'
            ? 1
            : undefined;

    const coordinator = this.deps.getCoordinator();
    const taskId = coordinator.addTask({
      description: toolDescription,
      prompt: params.prompt,
      subagentType,
      ...(params.model ? { model: params.model } : {}),
      ...(priorityWeight !== undefined ? { priority: priorityWeight } : {}),
    });

    /**
     * 2026-12-03（Agent 治理 P0-2）：执行与列表必须同源。
     * Coordinator 是**进程内存队列**，而 `/v1/agents/tasks` 读 TaskStore（SQLite）⇒
     * 本页发起的任务此前不会出现在本页列表。现在执行时同步写入 TaskStore，
     * 列表按 `metadata.agentTask` 过滤，二者使用同一份持久化状态。
     */
    const { getSharedSqliteTaskStore } =
      await import('@modules/tasks/db/sharedTaskStore');
    const { TaskType } = await import('@modules/tasks/types');
    const { TaskStatus } = await import('@openliri/kernel/taskStatus');
    const taskStore = await getSharedSqliteTaskStore();
    const baseMetadata: Record<string, unknown> = {
      ...(params.metadata ?? {}),
      agentTask: true,
      subagentType: subagentType ?? null,
      ...(params.priority ? { priority: params.priority } : {}),
      ...(params.model ? { model: params.model } : {}),
    };
    const mapTerminalStatus = (status: string): TaskStatusType =>
      status === 'completed'
        ? TaskStatus.COMPLETED
        : status === 'stopped'
          ? TaskStatus.KILLED
          : TaskStatus.FAILED;

    const persist = async (patch: {
      status: TaskStatusType;
      endTime?: number;
      tokenCount?: number;
      error?: string;
      result?: string;
      toolUseCount?: number;
    }): Promise<void> => {
      await taskStore.saveTaskState({
        id: taskId,
        type: TaskType.LOCAL_AGENT,
        status: patch.status,
        description: taskDescription,
        startTime,
        ...(patch.endTime !== undefined ? { endTime: patch.endTime } : {}),
        toolUseCount: patch.toolUseCount ?? 0,
        tokenCount: patch.tokenCount ?? 0,
        outputFile: '',
        outputOffset: 0,
        notified: false,
        ...(patch.error ? { error: patch.error } : {}),
        metadata: {
          ...baseMetadata,
          ...(patch.result !== undefined ? { result: patch.result } : {}),
        },
      });
    };

    const persistTerminal = async (
      patch: Parameters<typeof persist>[0]
    ): Promise<void> => {
      // 取消已被用户确认落盘为 KILLED：晚到的完成/失败结果不得覆盖（issue #1110）
      const current = await taskStore.getTaskState(taskId);
      if (current?.status === TaskStatus.KILLED) return;
      await persist(patch);
    };

    try {
      await persist({ status: TaskStatus.RUNNING });
    } catch (err) {
      // 初始持久化失败：回滚刚入队的 pending 任务，避免后续 executeAll 误执行孤儿任务
      coordinator.stopTask(taskId);
      throw err;
    }

    if (!params.runInBackground) {
      const { results } = await coordinator.executeAll();
      const task = results.find((r) => r.id === taskId);

      if (!task) {
        await persistTerminal({
          status: TaskStatus.FAILED,
          endTime: Date.now(),
        });
        return {
          agentId: taskId,
          content: '',
          state: 'failed',
          summary: {
            durationMs: Date.now() - startTime,
            tokensUsed: 0,
          },
        };
      }

      await persistTerminal({
        status: mapTerminalStatus(task.status),
        endTime: task.endTime ?? Date.now(),
        tokenCount: task.usage?.totalTokens ?? 0,
        toolUseCount: task.usage?.toolUses ?? 0,
        ...(task.error ? { error: task.error } : {}),
        ...(task.result ? { result: task.result } : {}),
      });

      return {
        agentId: taskId,
        content: task.result || task.error || '',
        state:
          task.status === 'completed'
            ? 'completed'
            : task.status === 'stopped'
              ? 'killed'
              : 'failed',
        summary: {
          durationMs:
            (task.endTime || Date.now()) - (task.startTime || startTime),
          tokensUsed: task.usage?.totalTokens || 0,
        },
      };
    }

    // 后台模式：启动执行但不阻塞返回；完成后回写 TaskStore。
    void coordinator
      .executeAll()
      .then(async ({ results }) => {
        const task = results.find((r) => r.id === taskId);
        if (!task) {
          await persistTerminal({
            status: TaskStatus.FAILED,
            endTime: Date.now(),
            error: 'Agent 任务执行结束但未返回任务结果',
          });
          return;
        }
        await persistTerminal({
          status: mapTerminalStatus(task.status),
          endTime: task.endTime ?? Date.now(),
          tokenCount: task.usage?.totalTokens ?? 0,
          toolUseCount: task.usage?.toolUses ?? 0,
          ...(task.error ? { error: task.error } : {}),
          ...(task.result ? { result: task.result } : {}),
        });
      })
      .catch((err) => {
        void persistTerminal({
          status: TaskStatus.FAILED,
          endTime: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return {
      agentId: taskId,
      content: '',
      state: 'running',
      summary: {
        durationMs: 0,
        tokensUsed: 0,
      },
    };
  }

  /**
   * 取消 Agent 任务（issue #136）：停止 Coordinator 中的运行并把 TaskStore 立即落为 KILLED。
   * Coordinator 未命中但持久层仍为 pending/running（例如重启遗留）时也收敛为 KILLED。
   */
  async cancelAgentTask(taskId: string): Promise<boolean> {
    const coordinator = this.deps.getCoordinator();
    const stopped = coordinator.stopTask(taskId);
    const { getSharedSqliteTaskStore } =
      await import('@modules/tasks/db/sharedTaskStore');
    const { TaskStatus } = await import('@openliri/kernel/taskStatus');
    const taskStore = await getSharedSqliteTaskStore();
    const state = await taskStore.getTaskState(taskId);
    if (!state || !isAgentTaskRecord(state)) {
      return false;
    }

    const terminalStatuses: string[] = [
      TaskStatus.COMPLETED,
      TaskStatus.FAILED,
      TaskStatus.KILLED,
      TaskStatus.LOST,
    ];
    if (terminalStatuses.includes(state.status)) {
      return false;
    }
    const cancellableStatuses: string[] = [
      TaskStatus.PENDING,
      TaskStatus.RUNNING,
      TaskStatus.BLOCKED,
    ];
    if (!stopped && !cancellableStatuses.includes(state.status)) {
      return false;
    }

    const now = Date.now();
    await taskStore.saveTaskState({
      ...state,
      status: TaskStatus.KILLED,
      endTime: state.endTime ?? now,
    });
    try {
      await taskStore.writeAuditLog({
        taskId,
        eventType: 'cancelled',
        oldStatus: state.status,
        newStatus: TaskStatus.KILLED,
        timestamp: now,
      });
    } catch (err) {
      logger.warn('Agent 任务取消审计写入失败（取消结果已落盘）', {
        taskId,
        error: String(err),
      });
    }
    return true;
  }

  async getAgentProgress(agentId: string): Promise<AgentProgress | undefined> {
    const progressMap: Record<string, number> = {
      pending: 0,
      blocked: 50,
      running: 50,
      completed: 100,
      failed: 100,
      killed: 100,
      lost: 100,
      stopped: 100,
      timed_out: 100,
    };
    const task = this.deps.getCoordinator().getTaskStatus(agentId);
    if (task) {
      return {
        agentId: task.id,
        state: task.status,
        progress: progressMap[task.status] || 0,
        message: task.description || task.error || task.status,
      };
    }

    const { getSharedSqliteTaskStore } =
      await import('@modules/tasks/db/sharedTaskStore');
    const taskStore = await getSharedSqliteTaskStore();
    const state = await taskStore.getTaskState(agentId);
    if (!state || !isAgentTaskRecord(state)) {
      return undefined;
    }
    return {
      agentId: state.id,
      state: state.status,
      progress: progressMap[state.status] || 0,
      message: state.description || state.error || state.status,
    };
  }

  async convertFile(params: ConvertFileParams): Promise<ConversionResult> {
    const options: ConversionOptions = {
      maxFileSize: params.options?.maxFileSize as number | undefined,
      includeMetadata: params.options?.includeMetadata as boolean | undefined,
      formatSpecific: params.options?.formatSpecific as
        | Record<string, unknown>
        | undefined,
    };

    return this.deps.getConverterEngine().convertFile(params.filePath, options);
  }

  async detectFileType(filePath: string): Promise<FileInfo> {
    let size = 0;
    try {
      const stat = fs.statSync(filePath);
      size = stat.size;
    } catch (_err) {
      size = 0;
    }

    return this.deps.getFileTypeDetector().detect(filePath, size);
  }
}
