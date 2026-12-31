// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ToolExecutionService — 工具执行服务
 *
 * P3（08-09）：从 ChatManager 提取 executeTool + _executeToolInternal，
 * 降低 ChatManager 上帝类复杂度。
 *
 * 依赖注入：所有 ChatManager 实例依赖通过构造函数注入，服务本身无状态。
 */

import { STATUS_TYPE } from '@shared/types';
import {
  getLogger,
  getOTelTracing,
  recordSandboxIntegrityDenied,
  recordToolFailure,
  runWithActiveSpan,
} from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { ErrorHandler, feature } from '@openliri/kernel';
import { convergenceDetector } from '../services/ConvergenceDetector.js';
import { toolResultRegistry } from '@modules/tool/ToolResultRegistry.js';
import { resolveToolCwd } from './toolCwdScope';
// 2026-11-28：回滚录制的相对路径基准目录与工具 cwd 同源（会话工作区，缺省项目根）
import {
  resolveManagedMediaAllowedDirs,
  resolveOutputDir,
  resolveProjectRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
// G8（2026-11-03）：会话工作区不可用时向事件流投影一次提示（界面可见）
import type { LiriEvent } from '@modules/session/types/events';
// T3 stage 7（2026-11-17）：媒体交付事件随图像结果登记外移至 `./imageResultRegistration`
// U-02 v2 / P3（2026-10-20）：工作区边界参数字段（与 LRO 共用同一纯函数，实现落 utils 避免 chat↔tasks 环）
import { PATH_ARG_KEYS } from '@openliri/infra/utils/toolContract';
import {
  TOOL_FAILURE_KIND_ABORTED,
  TOOL_INVOCATION_STATUS,
} from '@openliri/infra/utils/toolContract/ToolResult';
// R07-3（2026-10-07）：非幂等工具「重试」判定（唯一实现 = tools/toolEffects）
// S2-6（2026-10-11）：工具调用统一指标（工具名/结果/耗时/入参字节/估算 tokens）—— 唯一实现 = tools/monitoring
import {
  getRuntimeToolMeta,
  isNonIdempotentRetry,
  recordToolInvocation,
  type ToolInvocationStatus,
  // 2026-11-02：工具级重试预算（幂等声明 ⇒ 允许盲目重试；非幂等/未声明 ⇒ 禁止）
  resolveToolRetryBudget,
} from '@modules/tools';
// PR-3a（2026-10-23）：本次执行的沙箱信号（唯一解析点 = sandbox/sandboxExecutionSignal）
import {
  resolveFileIoToolModeHint,
  resolveSandboxExecutionSignal,
} from '@modules/sandbox';
import type { Tool } from '../../tools/types/Tool';
// Q1（2026-11-30）：发卡前可执行性预检 —— 按工具名查注册表（工具模块加载时自注册，
// 避免执行层直连工具子目录：R03-002 模块出口单一）
import { getApprovalPreview } from '@openliri/tool-runtime';
import { estimateTokens } from '@modules/ai';
import { configManager } from '@openliri/infra/config';
// D7 三期（2026-11-14）：把文件副作用归属到"当前正在执行的计划步骤"（无则不属于任何计划）
import { taskOrchestrator } from '@modules/tasks';
import {
  buildAgentProgressPartial,
  withToolTimeout,
  type TimeoutPartialProgress,
} from './ToolTimeoutWrapper.js';
// P0-3（#1818）：按工具入参解析有效超时（bash/powershell timeout、code_run timeoutMs）
import { resolveEffectiveToolTimeoutMs } from '@openliri/infra/config/shellTimeoutPolicy';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
// T3（2026-11-17）：本地查询工具（get_tool_result / session_lookup / list_tool_calls）短路
import { tryHandleLocalQueryTool } from './localQueryTools';
import { isPendingApprovalPayload } from './approvalSuspension';
import { invalidateGrepSearchCache } from '@openliri/tool-workspace';
// T3 stage 2（2026-11-17）：入口预检守卫（渠道来源 Taint / 用户「拒绝」终态）
import { evaluateToolPreflight } from './toolPreflight';
// T3 stage 3（2026-11-17）：权限闸门（注入断言 / authorizeToolCall / ask·deny 四出口）
import {
  applyToolPermissionGate,
  SUBCALL_APPROVAL_REQUIRED_REASON,
  type ToolPermissionGateOutcome,
} from './permissionGate';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
// T3 stage 4（2026-11-17）：图像输入路径守卫（补全 / 最接近修正 / 无参照拒绝）
import { guardImageInputPath } from './imagePathGuard';
// T3 stage 5（2026-11-17）：文件操作前回滚追踪（fire-and-forget）
import { trackFileOpBeforeExecute } from './rollbackTracker';
// T3 stage 6（2026-11-17）：工作区严格边界守卫（越界判定 / 失效 fail-fast / 审批分型）
import {
  formatManagedMediaRootsHint,
  formatWorkspaceRootsHint,
  guardWorkspaceBoundary,
  precheckWorkspaceBoundaryBeforePermission,
  type WorkspaceBoundaryDeps,
} from './workspaceBoundaryGuard';
// 既有导入路径兼容：三个越界文案纯函数已外移，此处按原模块名 re-export
export {
  formatWorkspaceEscapeError,
  formatWorkspaceInvalidError,
  formatWorkspaceRootsHint,
} from './workspaceBoundaryGuard';
// T3 stage 7（2026-11-17）：工具「需要审批」结果整形 + 图像结果登记/媒体事件
import { resolveToolApprovalOutcome } from './toolApprovalOutcome';
import { resolveToolFailureText } from './toolFailureText';
import { registerImageToolResults } from './imageResultRegistration';
import {
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
} from '@openliri/infra/utils/fileStateCache';
import type {
  ToolCall,
  ToolResult,
  ToolFailureKind,
  ToolResultImage,
  ToolIntegration,
} from '@modules/session/types/tool.js';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ImageContextService } from '../services/ImageContextService.js';
import type { RollbackIntegration } from '@openliri/infra/security';
// S1-1（2026-10-11）：审批作用域 / 快照类型（**仅类型导入**，运行时判定在 permission 层）
// LRO-07（2026-10-26）：deny 结构化依据（ruleId/来源/解除入口）⇒ 进工具结果 metadata
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
// B1（2026-12-06）：前置边界预检需要与权限闸门**同一**权限档解析（会话档 > 实例档）
import {
  isToolCallDenied,
  PermissionMode,
  resolveApprovalFingerprint,
  resolveEffectiveMode,
} from '@openliri/infra/permission';
// D2（2026-10-11）：权限管理器注入断言（生产 fail-fast，G9）
// T3 stage 3（2026-11-17）：权限闸门（注入断言 / authorizeToolCall / 四条出口）已外移
// `./permissionGate`；审批结果整形与指纹计算外移 `./toolApprovalOutcome`。
import type { ToolPermissionPort } from '@openliri/infra/permission';
import type { WorkMode } from '@openliri/infra/utils/contracts/workMode';

import {
  TRANSIENT_AWAITING_APPROVAL,
  MANAGED_MEDIA_PATH_TOOLS,
  DEFAULT_SLOW_TOOL_WARN_MS,
  resolveSlowToolWarnMs,
  readSlowToolWarnEnv,
  SCOPE_ARG_KEYS,
  SCOPE_VALUE_MAX_CHARS,
  summarizeToolScope,
  SCALE_DATA_KEYS,
  summarizeToolScale,
  resolveToolReportedMs,
  isWorkspaceSnapshotChanged,
} from './toolExecutionSupport';
import type {
  ToolSubcallRequest,
  ToolSubcallOutcome,
  ToolExecutionDeps,
} from './toolExecutionSupport';
import { ToolExecutionExecuteBase } from './toolExecutionExecuteBase';
export {
  TRANSIENT_AWAITING_APPROVAL,
  DEFAULT_SLOW_TOOL_WARN_MS,
  resolveSlowToolWarnMs,
  summarizeToolScope,
  summarizeToolScale,
  resolveToolReportedMs,
  isWorkspaceSnapshotChanged,
} from './toolExecutionSupport';
export type {
  ToolSubcallRequest,
  ToolSubcallOutcome,
  ToolExecutionDeps,
} from './toolExecutionSupport';
const logger = getLogger('chat:toolExecution');

/* ===================================================================
 *  ToolExecutionService
 * =================================================================== */

export class ToolExecutionService extends ToolExecutionExecuteBase {
  constructor(deps: ToolExecutionDeps) {
    super(deps);
  }

  /**
   * 形态④：解析本轮可访问根（列表优先，缺省回落单根 `workspacePath`）。
   *
   * 只在入参**含路径参数**时返回提示 —— 结构判定（`PATH_ARG_KEYS`），
   * 不做文案匹配（CS02），也不会给「无路径语义」的 ask 添噪声。
   */
  private _workspaceRootsHint(
    sessionId: string | undefined,
    args: Record<string, unknown> | undefined,
    toolName?: string,
    executionCwd?: string
  ): string {
    if (!args) return '';
    const hasPathArg = PATH_ARG_KEYS.some(
      (key) =>
        typeof args[key] === 'string' && (args[key] as string).trim() !== ''
    );
    if (!hasPathArg) return '';
    // B19 P1-D：受管媒体工具（执行期只认 ~/.pyapp/{media,output,attachments}）
    // 不得追加「本会话可访问根：<工作区>」——与真实路径域同源提示。
    if (toolName && MANAGED_MEDIA_PATH_TOOLS.has(toolName)) {
      return formatManagedMediaRootsHint(resolveManagedMediaAllowedDirs());
    }
    const listed = this.deps.getSessionWorkspaceRoots?.(sessionId) ?? [];
    const primary = this.deps.getSessionWorkspacePath(sessionId);
    const declaredRoots = listed.length > 0 ? listed : primary ? [primary] : [];
    // 2026-12-19：与 permissionGate 的裸会话 auto-local 边界同源（execution cwd + 受管 output/temp）。
    // 会话证据（session_mxt3fwyt6ff4c5c202）：裸会话写 attachments 触发审批时提示为空，
    // 模型不知道可写根在哪 ⇒ 反复换目录试。显式工作区仍只提示声明根。
    const roots =
      declaredRoots.length > 0
        ? declaredRoots
        : [
            ...new Set(
              [executionCwd, resolveOutputDir(), resolveTempDir()].filter(
                (root): root is string =>
                  typeof root === 'string' && root.length > 0
              )
            ),
          ];
    return formatWorkspaceRootsHint(roots);
  }

  /**
   * 2026-11-03 P0：会话工作区目录原本不存在、已在托管项目根下自动重建 ⇒ 首次投影提示。
   *
   * 为什么不静默：重建出的是**空目录**，原内容可能已被删除/移走 —— 用户必须知道
   * "任务能继续跑，但之前的产物不在里面了"（否则会误判为"文件被吞了"）。
   */
  protected async notifyRecreatedSessionWorkspace(
    sessionId: string,
    workspacePath: string
  ): Promise<void> {
    const appendStreamEvent = this.deps.appendStreamEvent;
    if (!appendStreamEvent) return;
    const event: LiriEvent<'assistant/status'> = {
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        content:
          `会话工作区不存在，已自动重建为空目录：${workspacePath}\n` +
          '任务会继续执行；但原目录里的文件可能已被删除或移走（如属误删，请用「重新定位」指回原目录）。',
        statusType: STATUS_TYPE.WORKSPACE_RECREATED,
      },
    };
    try {
      await appendStreamEvent(sessionId, event);
    } catch (err) {
      logger.warning('会话工作区重建提示投影失败', {
        sessionId,
        workspacePath,
        error: String(err),
      });
    }
  }

  /**
   * G8（2026-11-03）：把「会话工作区不可用」投影为 `assistant/status`（`statusType=workspace_invalid`）。
   *
   * 为什么走事件流：该提示需要**持久化 + 重载可见**（用户下次打开会话仍能看到根因），
   * 而 `logger.warning` 只在服务端日志里。投影失败**不影响**工具执行（如实记日志，不静默吞）。
   */
  protected async notifyInvalidSessionWorkspace(
    sessionId: string,
    workspacePath: string
  ): Promise<void> {
    const appendStreamEvent = this.deps.appendStreamEvent;
    if (!appendStreamEvent) return;
    const event: LiriEvent<'assistant/status'> = {
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        content:
          `会话工作区不可用：${workspacePath}\n` +
          '工具会以该无效目录启动子进程并失败（这不是 cmd.exe 缺失）。' +
          '请修正项目 sandboxPath，或为该会话指定一个真实存在的 workspacePath。',
        statusType: STATUS_TYPE.WORKSPACE_INVALID,
      },
    };
    try {
      await appendStreamEvent(sessionId, event);
    } catch (err) {
      logger.warning('会话工作区无效提示投影失败', {
        sessionId,
        workspacePath,
        error: String(err),
      });
    }
  }

  /**
   * 工作区严格边界守卫的依赖面（权限**前置预检**与执行前守卫**共用同一组**，
   * 避免两处各拼一份 deps 造成口径漂移 —— INV-EC-A1）。
   */
  protected _workspaceBoundaryDeps(): WorkspaceBoundaryDeps {
    return {
      isSessionWorkspaceStrict: this.deps.isSessionWorkspaceStrict,
      getSessionWorkspaceRoots: this.deps.getSessionWorkspaceRoots,
      requestWorkspaceScopeApproval: (sessionId, resolved) =>
        this._requestWorkspaceScopeApproval(sessionId, resolved),
    };
  }

  /**
   * B1（2026-10-30，issue #35）：越界时提交「允许本会话访问 `<target>`」审批卡。
   *
   * 同一会话 + 同一目标**只建一张**（查询既有 pending 卡去重，避免每轮重复刷屏）。
   * 批准后的加根与续跑在 `runtime/inboxApproval.ts` 的统一批准副作用里落地。
   *
   * 2026-11-04（运行态排查 P0-1）：DB 去重只覆盖「已落库的 pending」，而同一轮
   * `parallel_batch_execute` 里多个工具**并发**越界到同一目标时，都会在对方 submit 之前
   * 查不到卡 ⇒ 实测同一目标出现 2–3 张卡。这里加一层**进程内在途去重**弥补竞态。
   *
   * @returns 是否已有/已建审批卡（`false` = 提交失败，调用方据此如实告知模型）
   */
  private async _requestWorkspaceScopeApproval(
    sessionId: string | undefined,
    targetPath: string
  ): Promise<boolean> {
    if (!sessionId) return false;
    // 目标键归一（大小写 / 结尾分隔符），只用于进程内去重；DB 里的原值不动。
    const inFlightKey = `${sessionId}|${targetPath
      .replace(/[\\/]+$/, '')
      .toLowerCase()}`;
    if (this._workspaceScopeInFlight.has(inFlightKey)) return true;
    this._workspaceScopeInFlight.add(inFlightKey);
    try {
      const { inboxManager, INBOX_STATUS_PENDING } =
        await import('@openliri/service/runtime/InboxManager');
      const { items } = await inboxManager.list({
        sessionId,
        // 用规范常量（状态字面量棘轮：`pending` 不得裸写）
        status: INBOX_STATUS_PENDING,
        type: 'approval',
        limit: 50,
      });
      const duplicated = items.some(
        (item) =>
          item.metadata?.kind === 'workspace-scope' &&
          item.metadata?.workspaceScopeRoot === targetPath
      );
      if (duplicated) return true;

      await inboxManager.submit({
        sessionId,
        type: 'approval',
        title: `工作区访问申请: ${targetPath}`,
        message:
          `模型请求访问会话工作区之外的路径：\n${targetPath}\n\n` +
          '批准后该路径将加入本会话的工作区根，被拒的工具调用会自动重试；' +
          '拒绝则该调用保持被拒。',
        options: ['approve', 'deny'],
        offlineCapable: true,
        source: 'permission',
        metadata: {
          kind: 'workspace-scope',
          workspaceScopeRoot: targetPath,
          sourceModule: 'workspace-boundary',
          approvalScopeKind: 'once',
        },
      });
      logger.info('工作区越界审批卡已提交', { sessionId, targetPath });
      return true;
    } catch (error) {
      logger.warn('工作区越界审批卡提交失败（按未申请处理）', {
        sessionId,
        targetPath,
        error: String(error),
      });
      return false;
    } finally {
      // 提交结束即释放：之后同一目标的重复请求由 DB 的 pending 卡去重接住。
      this._workspaceScopeInFlight.delete(inFlightKey);
    }
  }

  /**
   * 语义护栏「便宜版」（2026-10-21）：取该会话**最近一条用户消息**作为意图文本。
   *
   * 只读、零副作用；找不到（无会话 / 无用户消息 / 内容为空）⇒ `undefined`
   * ⇒ 权限侧的偏离检查**不判**（宁漏勿误，见 `utils/toolContract/intentActionDeviation.ts`）。
   */
  private _resolveIntentText(sessionId?: string): string | undefined {
    const sid = sessionId ?? this.deps.currentSessionId;
    const session = this.deps.chatSessions.get(sid);
    if (!session) return undefined;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const message = session.messages[i];
      if (!message) continue;
      if (String(message.role).toLowerCase() !== 'user') continue;
      const content =
        typeof message.content === 'string' ? message.content.trim() : '';
      if (content) return content;
    }
    return undefined;
  }

  /**
   * R07-3（2026-10-07）：非幂等工具「重试」⇒ 返回把该次调用**升级为审批**的理由；无需升级 ⇒ `undefined`。
   *
   * - 判据唯一实现 = `tools/toolEffects.ts#isNonIdempotentRetry`（同工具名 + **同参数** + 上次失败）；
   * - 历史 = 本会话已记录的工具调用（`toolResultRegistry`，**进程内**）⇒ 重启后历史清空，
   *   故"跨重启重放"不被判定（spec §7-2 已如实登记）；
   * - 无 `sessionId` ⇒ 无历史可比 ⇒ 不升级（CS03：不猜测）。
   */
  private _resolveNonIdempotentRetryReason(
    name: string,
    args: Record<string, unknown>,
    sessionId?: string
  ): string | undefined {
    if (!sessionId) return undefined;
    const history = toolResultRegistry.listBySession(sessionId).map((c) => ({
      toolName: c.toolName,
      arguments: c.arguments,
      error: c.result?.error,
    }));
    if (
      !isNonIdempotentRetry(name, args, history, {
        declaredIdempotent: getRuntimeToolMeta(name)?.idempotent === true,
      })
    ) {
      return undefined;
    }
    return (
      `非幂等工具 '${name}' 的「重试」需要用户审批：本会话中**同参数**的上一次调用已失败，` +
      '原样重放可能造成副作用重复（重复写入 / 发送 / 扣费）。请确认后再执行。'
    );
  }

  /**
   * 取已注册的工具对象（未注册 / 懒加载未解包 ⇒ `undefined`）。
   *
   * 两处消费同口径（2026-10-23）：① 权限判定按工具**声明**派生风险（PR-0）；
   * ② 文件类工具的 `modeHint`（方案 A：只有 `sandboxLevel === 'file-io'` 才可能
   * 在容器/远端工作区里执行）。取不到 ⇒ 调用方各自回退（不猜）。
   */
  protected _resolveRegisteredTool(name: string): Tool | undefined {
    try {
      const registry = this.deps.getToolRegistry() as {
        getTool?: (name: string) => Tool | undefined;
      } | null;
      return registry?.getTool?.(name);
    } catch {
      return undefined;
    }
  }

  /**
   * 权限闸门依赖面（顶层执行与 PTC 子调用**共用同一份**，避免两套判定口径漂移）。
   */
  protected _applyPermissionGate(params: {
    toolCall: { id: string; name: string; sessionId?: string };
    args: Record<string, unknown>;
    executionCwd: string;
    suppressApproval?: boolean;
    subcallApprovalWait?: boolean;
  }): Promise<ToolPermissionGateOutcome> {
    const { toolCall, args, executionCwd } = params;
    return applyToolPermissionGate({
      toolCall,
      args,
      executionCwd,
      ...(params.suppressApproval ? { suppressApproval: true } : {}),
      ...(params.subcallApprovalWait ? { subcallApprovalWait: true } : {}),
      deps: {
        getPermissionManager: () =>
          this.deps.getPermissionManager() as
            | ToolPermissionPort
            | null
            | undefined,
        resolveRegisteredTool: (name) => this._resolveRegisteredTool(name),
        getSessionApprovalMode: this.deps.getSessionApprovalMode,
        getSessionPermissionMode: this.deps.getSessionPermissionMode,
        getSessionWorkMode: this.deps.getSessionWorkMode,
        getSessionSandboxPermissionLevel:
          this.deps.getSessionSandboxPermissionLevel,
        getCurrentTurn: this.deps.getCurrentTurn,
        getSessionWorkspacePath: (sessionId) =>
          this.deps.getSessionWorkspacePath(sessionId),
        getSessionWorkspaceRoots: this.deps.getSessionWorkspaceRoots,
        getSessionAutonomy: this.deps.getSessionAutonomy,
        isCommandApproved: (name, callArgs, sessionId, fingerprint) =>
          this.deps.isCommandApproved(name, callArgs, sessionId, fingerprint),
        workspaceRootsHint: (sessionId, callArgs) =>
          this._workspaceRootsHint(
            sessionId,
            callArgs,
            toolCall.name,
            executionCwd
          ),
        resolveNonIdempotentRetryReason: (name, callArgs, sessionId) =>
          this._resolveNonIdempotentRetryReason(name, callArgs, sessionId),
        resolveIntentText: (sessionId) => this._resolveIntentText(sessionId),
        awaitingApprovalStatus: TRANSIENT_AWAITING_APPROVAL,
        // Q1（2026-11-30）：发卡前可执行性预检 —— 批准也执行不了的命令不建卡
        previewApprovalBlock: (name, callArgs) =>
          getApprovalPreview(name)?.(callArgs) ?? null,
      },
    });
  }

  /**
   * PTC（2026-12-25）：**子调用执行端口** —— 复用顶层完整管线
   * （shield/禁用/策略/权限/审批策略/边界/回滚/图像守卫），但：
   * - 命中 `ask` 不建审批卡（`suppressApproval`）⇒ 返回 `APPROVAL_REQUIRED`；
   * - 不写顶层 tool/result 消息、不触发顶层审批/通知事件；
   * - 供 `code_run` 的 `tools.*` / `__liriRuntime.callTool` 经宿主注入调用。
   *
   * Phase 2：外层统一记录子调用指标（次数/耗时/成败/入参字节，不落参数原文）。
   */
  async executeSubToolCall(
    req: ToolSubcallRequest
  ): Promise<ToolSubcallOutcome> {
    const startedAt = Date.now();
    const inputJson = JSON.stringify(req.args ?? {});
    let ok = false;
    try {
      const outcome = await this._executeSubToolCallInner(req);
      ok = outcome.ok;
      return outcome;
    } finally {
      recordToolInvocation({
        toolName: req.toolName,
        durationMs: Date.now() - startedAt,
        success: ok,
        inputBytes: inputJson.length,
        estimatedTokens: estimateTokens(inputJson),
      });
    }
  }

  /* ===============================================================
   *  execute() — 工具执行入口（原 ChatManager.executeTool）
   * =============================================================== */

  async execute(
    toolCall: ToolCall,
    // 2026-08-24 进度链路打通：opts 增加 onProgress（工具细粒度进度回调）
    opts?: {
      useErrorHandler?: boolean;
      onProgress?: (progress: {
        toolUseID: string;
        data: Record<string, unknown>;
      }) => void;
      /** PTC：本轮模型可见工具名（wire-safe；来自本轮 toolDefinitions / 重放快照） */
      visibleToolNames?: readonly string[];
    }
  ): Promise<ToolResult> {
    const otel = getOTelTracing();
    const toolSpan = otel.startSpanOrNoop(`chat.executeTool.${toolCall.name}`, {
      'tool.name': toolCall.name,
    });
    // 让工具 span 在执行期间**活动**：下游出站（MCP 等）据此注入 traceparent（§6-#6）
    /**
     * 2026-12-06（R2-5）：`agent` 长工具超时时回传**超时前的部分进度**。
     *
     * 仅 agent 启用：其他工具的进度事件语义各异，不能当作"部分结果"喂回模型。
     * 环形缓冲只保留最近 20 条，避免长任务无限增长。
     */
    const isAgentTool = toolCall.name === TOOL_NAME_CONSTANTS.agent;
    const recentProgress: Array<{
      toolUseID: string;
      data: Record<string, unknown>;
    }> = [];
    const progressTap = (progress: {
      toolUseID: string;
      data: Record<string, unknown>;
    }) => {
      if (isAgentTool) {
        recentProgress.push(progress);
        if (recentProgress.length > 20) recentProgress.shift();
      }
      opts?.onProgress?.(progress);
    };
    const getPartial = isAgentTool
      ? (): TimeoutPartialProgress | null =>
          buildAgentProgressPartial(recentProgress)
      : undefined;
    // P0-3（#1818）：外层包装器不再恒传 undefined；对 shell/code_run 透传
    // `min(工具自报 timeout + 余量, 宿主上限)`，其他工具保持 undefined（沿用 env/默认上限）
    const toolTimeoutMs = resolveEffectiveToolTimeoutMs(
      toolCall.name,
      toolCall.arguments
    );
    const runTool = (signal?: AbortSignal) =>
      runWithActiveSpan(toolSpan, () =>
        this._executeInternal(
          toolCall,
          progressTap,
          opts?.visibleToolNames,
          signal
        )
      );
    const startedAt = Date.now();
    // #5（2026-09-24）：留存本次结果，供 finally 的耗时构成分解读取（工具自报规模/耗时）
    let latestResult: ToolResult | undefined;
    try {
      // Phase 2: ErrorHandler 双路径
      if (opts?.useErrorHandler && this.deps.enableErrorHandler) {
        try {
          // 2026-11-02 根因修复：盲目重试必须过「幂等声明」闸门（唯一事实源 = tools/toolEffects）。
          // 此前对所有工具写死 retry×2 ⇒ bash / file_write 等**已产生副作用后抛错**会被原样重放。
          // 2026-11-20（第 ② 步）：按 op 覆盖 —— 复合工具的只读子操作（vfs read/cron list…）可重试；
          // 不传/判别值缺失时自动回退工具级声明（保守）。
          const retryBudget = resolveToolRetryBudget(
            toolCall.name,
            toolCall.arguments
          );
          const handled = await ErrorHandler.handleAsync(
            () => withToolTimeout(runTool, toolCall, toolTimeoutMs, getPartial),
            retryBudget
          );
          if (!handled.success && retryBudget.maxRetries === 0) {
            logger.warn('工具执行失败，且按幂等声明不自动重试', {
              toolName: toolCall.name,
            });
          }
          const resolved: ToolResult =
            handled.success && handled.result
              ? handled.result
              : {
                  toolCallId: toolCall.id ?? '',
                  toolName: toolCall.name,
                  error: handled.error
                    ? String(handled.error)
                    : 'Tool execution failed',
                  // 2026-12-03：ErrorHandler 兜底的合成失败同样必须带归因（INV-EC-O2）
                  failureKind: 'tool_error',
                };
          latestResult = resolved;
          return resolved;
        } catch (err) {
          await handleError(err, {
            module: 'chat:toolExecution',
            action: 'executeTool_errorHandler_fallback',
          });
          logger.warn('ErrorHandler failed, falling back to direct execution', {
            error: err instanceof Error ? err.message : String(err),
          });
          latestResult = await withToolTimeout(
            runTool,
            toolCall,
            toolTimeoutMs,
            getPartial
          );
          return latestResult;
        }
      }
      const result = await withToolTimeout(
        runTool,
        toolCall,
        toolTimeoutMs,
        getPartial
      );
      latestResult = result;
      // Phase 2: 收敛检测
      try {
        convergenceDetector.recordToolCall(
          toolCall.sessionId ?? '',
          toolCall.name,
          !result.error,
          toolCall.arguments as Record<string, unknown> | undefined
        );
      } catch (err) {
        logger.debug('convergenceDetector.recordToolCall skipped', {
          toolName: toolCall.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return result;
    } catch (err) {
      await handleError(err, {
        module: 'chat:toolExecution',
        action: 'executeTool_fallback',
      });
      // S2-6：把 catch 的终态也落到 `latestResult`，使 `finally` 的统一指标能如实记 `result=error`
      latestResult = {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        result: null,
        error: err instanceof Error ? err.message : String(err),
      };
      return latestResult;
    } finally {
      // S2-6（2026-10-11）：**工具调用统一指标**（唯一出口 ⇒ 一处插桩覆盖全部路径）。
      // 误调用率 = `tools.invocation.total{tool,result=error}` / 同 tool 的 total（派生，CS02 不做文案分类）。
      const durationMs = Date.now() - startedAt;
      const inputJson = JSON.stringify(toolCall.arguments ?? {});
      const failureKind = latestResult?.failureKind;
      const pendingApproval =
        latestResult !== undefined &&
        latestResult.error !== undefined &&
        isPendingApprovalPayload(latestResult.result);
      const toolStatus: ToolInvocationStatus =
        latestResult === undefined || latestResult.error === undefined
          ? TOOL_INVOCATION_STATUS.SUCCESS
          : failureKind === TOOL_FAILURE_KIND_ABORTED
            ? TOOL_INVOCATION_STATUS.ABORTED
            : pendingApproval
              ? TOOL_INVOCATION_STATUS.PENDING_APPROVAL
              : TOOL_INVOCATION_STATUS.ERROR;
      const rawMetaCode = (
        latestResult as { metadata?: Record<string, unknown> } | undefined
      )?.metadata?.['code'];
      const toolCode =
        typeof rawMetaCode === 'string' ? rawMetaCode : undefined;
      recordToolInvocation({
        toolName: toolCall.name,
        durationMs,
        success: toolStatus === 'success',
        status: toolStatus,
        failureKind,
        code: toolCode,
        sessionId: toolCall.sessionId,
        inputBytes: inputJson.length,
        estimatedTokens: estimateTokens(inputJson),
      });
      // #2747：shell/写入类工具成功可能改盘，清空 Grep 重复搜索缓存，避免返回旧结果。
      if (
        toolStatus === 'success' &&
        [
          'bash',
          'BashTool',
          'powershell',
          'PowerShellTool',
          'code_run',
          'file_write',
          'file_delete',
          'file_edit',
        ].includes(toolCall.name)
      ) {
        invalidateGrepSearchCache();
      }
      if (toolStatus !== 'success') {
        if (toolStatus === TOOL_INVOCATION_STATUS.ERROR) {
          recordToolFailure(toolCall.name, failureKind ?? 'unclassified');
          if (failureKind === 'sandbox_integrity_blocked') {
            recordSandboxIntegrityDenied(toolCall.name);
          }
        }
        logger.warn('tools:invocation.end', {
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          sessionId: toolCall.sessionId ?? '',
          status: toolStatus,
          failureKind,
          code: toolCode,
          durationMs,
        });
      }
      // O3-2（2026-09-24「会话暴露问题分析与优化方案」§五）：**工具耗时探针**。
      // 现象来源：导出记录 §二 的实测读数（grep 56.3s / file_read 56.0s / glob·grep 30.4s×3），
      // 与"静默终止"叠加放大"长时间无反馈"的观感（问题清单 P2）。此前**无统一耗时观测点**
      //（各搜索工具自报的 `durationMs` 不覆盖全部工具，也无阈值告警）。
      // 本处是工具执行的统一出口 ⇒ 一处插桩覆盖全部路径（只观测，不改行为）。
      const elapsedMs = Date.now() - startedAt;
      toolSpan.setAttribute('tool.elapsed_ms', elapsedMs);
      const slowWarnMs = resolveSlowToolWarnMs();
      if (elapsedMs >= slowWarnMs) {
        // #5（2026-09-24，本次追加）：把"慢"分解为可行动的构成 ——
        //  · `scope`：作用范围（路径/pattern/include…）⇒ 判断是否范围过大
        //  · `scale`：结果规模 + **遍历规模**（工具自报）⇒ 区分"遍历范围大"与"单文件读取慢"
        //  · `toolReportedMs` / `overheadMs`：工具内部耗时 vs 出口总耗时 ⇒ 包装/排队开销
        // 工具未提供对应数据时**省略该字段**（不臆造，CS06）。
        const scope = summarizeToolScope(toolCall.arguments);
        // chat 域 `ToolResult.result` 即工具自报 payload（见 `_executeInternal` 的
        // `result: toolResult.data || toolResult.result`）
        const scale = summarizeToolScale(latestResult?.result);
        const toolReportedMs = resolveToolReportedMs(latestResult?.result);
        logger.warn('工具执行耗时超过告警阈值（O3-2 探针）', {
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          sessionId: toolCall.sessionId ?? '',
          elapsedMs,
          thresholdMs: slowWarnMs,
          ...(scope ? { scope } : {}),
          ...(scale ? { scale } : {}),
          ...(toolReportedMs !== undefined
            ? { toolReportedMs, overheadMs: elapsedMs - toolReportedMs }
            : {}),
        });
      }
      otel.endSpanSafe(toolSpan);
    }
  }
}
