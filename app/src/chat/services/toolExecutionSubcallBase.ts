// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ToolExecutionService 子调用执行基类（自 ToolExecutionService.ts 按职责拆分）。
 */

import { STATUS_TYPE } from '@shared/types';
import {
  getLogger,
  getOTelTracing,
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
import {
  resolveManagedMediaAllowedDirs,
  resolveOutputDir,
  resolveProjectRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import { PATH_ARG_KEYS } from '@openliri/infra/utils/toolContract';
import {
  getRuntimeToolMeta,
  isNonIdempotentRetry,
  recordToolInvocation,
  // 2026-11-02：工具级重试预算（幂等声明 ⇒ 允许盲目重试；非幂等/未声明 ⇒ 禁止）
  resolveToolRetryBudget,
} from '@modules/tools';
import {
  resolveFileIoToolModeHint,
  resolveSandboxExecutionSignal,
} from '@modules/sandbox';
import type { Tool } from '../../tools/types/Tool';
import { getApprovalPreview } from '@openliri/tool-runtime';
import { estimateTokens } from '@modules/ai';
import { configManager } from '@openliri/infra/config';
import { taskOrchestrator } from '@modules/tasks';
import {
  buildAgentProgressPartial,
  withToolTimeout,
  type TimeoutPartialProgress,
} from './ToolTimeoutWrapper.js';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { tryHandleLocalQueryTool } from './localQueryTools';
import { evaluateToolPreflight } from './toolPreflight';
import {
  applyToolPermissionGate,
  SUBCALL_APPROVAL_REQUIRED_REASON,
  type ToolPermissionGateOutcome,
} from './permissionGate';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { guardImageInputPath } from './imagePathGuard';
import { trackFileOpBeforeExecute } from './rollbackTracker';
import {
  formatManagedMediaRootsHint,
  formatWorkspaceRootsHint,
  guardWorkspaceBoundary,
  precheckWorkspaceBoundaryBeforePermission,
  type WorkspaceBoundaryDeps,
} from './workspaceBoundaryGuard';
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
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
import {
  isToolCallDenied,
  PermissionMode,
  resolveApprovalFingerprint,
  resolveEffectiveMode,
} from '@openliri/infra/permission';
import type { ToolPermissionPort } from '@openliri/infra/permission';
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

const logger = getLogger('chat:toolExecution');

export abstract class ToolExecutionSubcallBase {
  public readonly deps: ToolExecutionDeps;
  protected readonly _readFileStateCaches = new Map<string, FileStateCache>();
  protected readonly _workspaceScopeInFlight = new Set<string>();

  constructor(deps: ToolExecutionDeps) {
    this.deps = deps;
  }

  protected abstract _applyPermissionGate(params: {
    toolCall: { id: string; name: string; sessionId?: string };
    args: Record<string, unknown>;
    executionCwd: string;
    suppressApproval?: boolean;
    subcallApprovalWait?: boolean;
  }): Promise<ToolPermissionGateOutcome>;
  protected abstract _resolveRegisteredTool(name: string): Tool | undefined;
  protected abstract _workspaceBoundaryDeps(): WorkspaceBoundaryDeps;

  /** B1：获取/创建指定会话的文件状态缓存 */
  getReadFileStateCache(sessionId: string | undefined): FileStateCache {
    const key = sessionId || 'default';
    let cache = this._readFileStateCaches.get(key);
    if (!cache) {
      cache = createFileStateCacheWithSizeLimit(100);
      this._readFileStateCaches.set(key, cache);
    }
    return cache;
  }

  protected async _executeSubToolCallInner(
    req: ToolSubcallRequest
  ): Promise<ToolSubcallOutcome> {
    // PTC Phase 3：子调用前校验会话工作区未切换（切换即中止，不执行子调用）
    if (
      isWorkspaceSnapshotChanged(
        req.parentContext.workspaceSnapshot,
        this.deps.getSessionWorkspacePath(req.sessionId),
        this.deps.getSessionWorkspaceRoots?.(req.sessionId) ?? []
      )
    ) {
      return {
        ok: false,
        error:
          'WORKSPACE_CHANGED: session workspace changed during code_run; aborting program',
        errorCode: 'WORKSPACE_CHANGED',
        failureKind: 'permission_denied',
      };
    }

    const toolCall: ToolCall = {
      id: req.toolCallId,
      name: req.toolName,
      arguments: req.args ?? {},
      sessionId: req.sessionId,
    };
    let args: Record<string, unknown> = req.args ?? {};

    // 1) 入口预检（不可信来源 / 用户拒绝终态）
    const preflight = evaluateToolPreflight({
      toolCall,
      isUntrustedSession: () => this._isUntrustedSession(req.sessionId),
      isSideChatSession: () => this._isSideChatSession(req.sessionId),
    });
    if (preflight) return this._toSubcallOutcome(preflight);

    // 2) 未知工具 fail-fast（先于权限链）
    const registeredTool = this._resolveRegisteredTool(req.toolName);
    if (!registeredTool) {
      return {
        ok: false,
        error: `Tool ${req.toolName} not found`,
        errorCode: 'UNKNOWN_TOOL',
        failureKind: 'not_found',
      };
    }

    const sessionWorkspacePath = this.deps.getSessionWorkspacePath(
      req.sessionId
    );
    const cwdDecision = resolveToolCwd(sessionWorkspacePath, undefined, {
      sessionId: req.sessionId,
    });
    const permissionManager = this.deps.getPermissionManager() as
      | ToolPermissionPort
      | null
      | undefined;
    // 3) 严格工作区边界前置预检（与顶层一致）
    if (permissionManager) {
      const boundaryPrecheck = await precheckWorkspaceBoundaryBeforePermission({
        toolCall,
        args,
        sessionWorkspacePath: sessionWorkspacePath ?? undefined,
        permissionMode: resolveEffectiveMode(
          this.deps.getSessionPermissionMode?.(req.sessionId),
          permissionManager.getMode?.() ?? PermissionMode.DEFAULT
        ),
        deps: this._workspaceBoundaryDeps(),
      });
      if (boundaryPrecheck) return this._toSubcallOutcome(boundaryPrecheck);
    }

    // 4) 完整权限闸门（P0：抑制 Inbox 提交 ⇒ APPROVAL_REQUIRED；opt-in 等待模式：提交卡并轮询）
    const approvalWaitEnabled =
      feature('CODE_MODE_PTC_APPROVAL_WAIT') &&
      (req.approvalWaitTimeoutMs ?? 0) > 0;
    const permissionGate = await this._applyPermissionGate({
      toolCall,
      args,
      executionCwd: cwdDecision.cwd,
      ...(approvalWaitEnabled
        ? { subcallApprovalWait: true }
        : { suppressApproval: true }),
    });
    if (permissionGate.result) {
      if (
        approvalWaitEnabled &&
        permissionGate.result.metadata?.pendingApproval === true
      ) {
        const waitOutcome = await this._waitForSubcallApproval({
          toolCall,
          args,
          registeredTool,
          permissionResult: permissionGate.result,
          timeoutMs: req.approvalWaitTimeoutMs ?? 0,
          abortController: req.parentContext.abortController,
        });
        if (waitOutcome) return waitOutcome;
        // 等待审批期间工作区可能被切换 ⇒ 批准后再次校验快照（与子调用前同口径）
        if (
          isWorkspaceSnapshotChanged(
            req.parentContext.workspaceSnapshot,
            this.deps.getSessionWorkspacePath(req.sessionId),
            this.deps.getSessionWorkspaceRoots?.(req.sessionId) ?? []
          )
        ) {
          return {
            ok: false,
            error:
              'WORKSPACE_CHANGED: session workspace changed while waiting for approval; aborting program',
            errorCode: 'WORKSPACE_CHANGED',
            failureKind: 'permission_denied',
          };
        }
      } else {
        return this._toSubcallOutcome(permissionGate.result);
      }
    }
    const effectivePermissionMode = permissionGate.effectivePermissionMode;

    // 5) 图像输入路径守卫（可能与顶层同样补齐/修正入参）
    const imageGuard = await guardImageInputPath({
      toolCall,
      args,
      deps: {
        imageContextService: this.deps.imageContextService,
        getSession: (sessionId) => this.deps.chatSessions.get(sessionId),
        getSessionWorkspacePath: (sessionId) =>
          this.deps.getSessionWorkspacePath(sessionId),
      },
    });
    if (imageGuard.result) return this._toSubcallOutcome(imageGuard.result);
    if (imageGuard.patchedArgs) {
      args = imageGuard.patchedArgs;
      toolCall.arguments = imageGuard.patchedArgs;
    }

    // 6) 回滚 pre-image 追踪
    await trackFileOpBeforeExecute({
      toolCall,
      args,
      deps: {
        rollbackIntegrations: this.deps.rollbackIntegrations,
        getSession: (sessionId) =>
          this.deps.sessionGateway.getSession(sessionId),
        getRunningStep: (sessionId) =>
          taskOrchestrator.getRunningStepForSession(sessionId),
        getToolBaseDir: (sessionId) =>
          this.deps.getSessionWorkspacePath(sessionId) ?? resolveProjectRoot(),
      },
    });

    // 7) 工作区严格边界守卫
    const boundaryBlock = await guardWorkspaceBoundary({
      toolCall,
      args,
      sessionWorkspacePath: sessionWorkspacePath ?? undefined,
      deps: this._workspaceBoundaryDeps(),
    });
    if (boundaryBlock) return this._toSubcallOutcome(boundaryBlock);

    // 8) 执行（context 与顶层同源：cwd/env/readFileState/abort/sandbox）
    const registry = this.deps.getToolRegistry() as unknown as {
      executeTool: (
        params: { toolName: string; input: Record<string, unknown> },
        context: Record<string, unknown>,
        onProgress?: (progress: {
          toolUseID: string;
          data: Record<string, unknown>;
        }) => void
      ) => Promise<{
        data?: unknown;
        output?: string;
        error?: string;
        success?: boolean;
        metadata?: Record<string, unknown>;
        requireApproval?: boolean;
        approvalReason?: string;
        failureKind?: ToolFailureKind;
        status?: string;
      }>;
    } | null;
    if (!registry) {
      return {
        ok: false,
        error: 'TOOL_REGISTRY_UNAVAILABLE',
        errorCode: 'TOOL_REGISTRY_UNAVAILABLE',
        failureKind: 'env_unavailable',
      };
    }
    const parentAbort = req.parentContext.abortController;
    const planWorkMode =
      this.deps.getSessionWorkMode?.(req.sessionId) === 'plan'
        ? ('plan' as const)
        : undefined;
    const context: Record<string, unknown> = {
      toolUseId: req.toolCallId,
      sessionId: req.sessionId,
      ...(this.deps.updateSessionWorkspace && req.sessionId
        ? {
            updateSessionWorkspace: (workspacePath: string) =>
              this.deps.updateSessionWorkspace!(req.sessionId!, workspacePath),
          }
        : {}),
      ...(effectivePermissionMode === PermissionMode.BYPASS || planWorkMode
        ? {
            policyContext: {
              ...(effectivePermissionMode === PermissionMode.BYPASS
                ? {
                    permissionAuthorized: true,
                    autoApproved: true,
                    permissionMode: effectivePermissionMode,
                  }
                : {}),
              ...(planWorkMode ? { workMode: planWorkMode } : {}),
            },
          }
        : {}),
      sandbox: resolveSandboxExecutionSignal({
        modeHint: resolveFileIoToolModeHint(
          this._resolveRegisteredTool(toolCall.name)?.sandboxLevel
        ),
        ...(this.deps.getSessionSandboxPermissionLevel?.(req.sessionId)
          ? {
              permissionLevel: this.deps.getSessionSandboxPermissionLevel(
                req.sessionId
              ),
            }
          : {}),
      }),
      options: {
        cwd: cwdDecision.cwd,
        workspaceId: this.deps.getSessionWorkspaceId(req.sessionId),
        env: configManager.envSnapshot(),
      },
      readFileState: this.getReadFileStateCache(req.sessionId),
      ...(parentAbort ? { abortController: parentAbort } : {}),
      ...(req.parentContext.visibleToolNames
        ? { visibleToolNames: req.parentContext.visibleToolNames }
        : {}),
      ...(req.parentContext.workspaceSnapshot
        ? { workspaceSnapshot: req.parentContext.workspaceSnapshot }
        : {}),
    };

    let toolResult: Awaited<ReturnType<typeof registry.executeTool>>;
    try {
      toolResult = await registry.executeTool(
        { toolName: req.toolName, input: args },
        context,
        req.onProgress
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'CODE_RUN_FAILED',
        failureKind: 'tool_error',
      };
    }

    // 9) 工具内 requireApproval：bypass 直接复跑一次；其余返回 APPROVAL_REQUIRED
    const needsApproval =
      toolResult.requireApproval === true ||
      toolResult.status === (ToolExecutionStatus.REQUIRES_APPROVAL as string);
    if (needsApproval) {
      if (effectivePermissionMode === PermissionMode.BYPASS) {
        try {
          toolResult = await registry.executeTool(
            { toolName: req.toolName, input: args },
            context,
            req.onProgress
          );
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            errorCode: 'CODE_RUN_FAILED',
            failureKind: 'tool_error',
          };
        }
        const stillNeedsApproval =
          toolResult.requireApproval === true ||
          toolResult.status ===
            (ToolExecutionStatus.REQUIRES_APPROVAL as string);
        if (stillNeedsApproval) {
          return {
            ok: false,
            error: `APPROVAL_REQUIRED: 工具 '${req.toolName}' 在 bypass 复跑后仍要求审批`,
            errorCode: 'APPROVAL_REQUIRED',
            failureKind: 'permission_denied',
          };
        }
      } else {
        return {
          ok: false,
          error:
            `APPROVAL_REQUIRED: 工具 '${req.toolName}' 需要审批` +
            `（${toolResult.approvalReason || '需要用户确认'}）。` +
            '程序内不会挂起等待审批；请改用原生工具调用发起审批。',
          errorCode: 'APPROVAL_REQUIRED',
          failureKind: 'permission_denied',
        };
      }
    }

    const error = resolveToolFailureText(toolCall.name, toolResult as never);
    // PTC 子调用：登记图像上下文/受管路径，但不广播顶层媒体交付事件（不回传 base64）
    registerImageToolResults({
      toolCall,
      args,
      resultData: toolResult.data as Record<string, unknown> | undefined,
      hasError: Boolean(error),
      deps: { imageContextService: this.deps.imageContextService },
      cwd: cwdDecision.cwd,
      emitMediaEvent: false,
    });
    if (error) {
      const metadata = toolResult.metadata;
      const reason =
        typeof metadata?.reason === 'string' ? metadata.reason : undefined;
      return {
        ok: false,
        error,
        ...(this._errorCodeForSubcall(reason, metadata, toolResult.failureKind)
          ? {
              errorCode: this._errorCodeForSubcall(
                reason,
                metadata,
                toolResult.failureKind
              ),
            }
          : {}),
        ...(toolResult.failureKind
          ? { failureKind: toolResult.failureKind }
          : {}),
      };
    }
    return {
      ok: true,
      result: toolResult.data ?? toolResult.output ?? null,
    };
  }

  protected _errorCodeForSubcall(
    reason: string | undefined,
    metadata: Record<string, unknown> | undefined,
    failureKind: ToolFailureKind | undefined
  ): string | undefined {
    if (reason === SUBCALL_APPROVAL_REQUIRED_REASON) return 'APPROVAL_REQUIRED';
    if (reason === 'tool_disabled') return 'TOOL_DISABLED';
    if (reason === 'policy_denied') return 'POLICY_DENIED';
    if (reason === 'permission_denied') return 'PERMISSION_DENIED';
    if (metadata?.permissionDeny) return 'PERMISSION_DENIED';
    if (failureKind === 'permission_denied') return 'PERMISSION_DENIED';
    if (failureKind === 'not_found') return 'UNKNOWN_TOOL';
    return undefined;
  }

  protected _toSubcallOutcome(result: ToolResult): {
    ok: boolean;
    result?: unknown;
    error?: string;
    errorCode?: string;
    failureKind?: ToolFailureKind;
  } {
    if (result.error) {
      const metadata = result.metadata;
      const reason =
        typeof metadata?.reason === 'string' ? metadata.reason : undefined;
      const errorCode = this._errorCodeForSubcall(
        reason,
        metadata,
        result.failureKind
      );
      return {
        ok: false,
        error: result.error,
        ...(errorCode ? { errorCode } : {}),
        ...(result.failureKind ? { failureKind: result.failureKind } : {}),
      };
    }
    return { ok: true, result: result.result ?? null };
  }

  /**
   * PTC 子调用审批等待（opt-in）：轮询放行缓存 / 用户拒绝 / 取消 / 超时。
   * 返回 `null` ⇒ 已批准，可继续执行；返回 outcome ⇒ 失败终态。
   */
  protected async _waitForSubcallApproval(params: {
    toolCall: ToolCall;
    args: Record<string, unknown>;
    registeredTool: unknown;
    permissionResult: ToolResult;
    timeoutMs: number;
    abortController?: AbortController;
  }): Promise<ToolSubcallOutcome | null> {
    const fingerprint = resolveApprovalFingerprint(
      params.registeredTool as never,
      params.args
    );
    const deadline = Date.now() + Math.max(1, params.timeoutMs);
    const inboxIdRaw = (
      params.permissionResult.result as { inboxId?: unknown } | undefined
    )?.inboxId;
    const inboxId = typeof inboxIdRaw === 'string' ? inboxIdRaw : undefined;
    while (true) {
      if (isToolCallDenied(params.toolCall.sessionId, params.toolCall.id)) {
        return {
          ok: false,
          error: `用户拒绝执行该工具调用（${params.toolCall.name}）。`,
          errorCode: 'PERMISSION_DENIED',
          failureKind: 'permission_denied',
        };
      }
      // 取消优先于缓存命中：程序已中止时，即使审批恰好落定也不得继续执行
      if (params.abortController?.signal.aborted) {
        await this._expirePendingApprovalCard(inboxId);
        return {
          ok: false,
          error: 'ABORTED: 等待子调用审批期间程序被取消。',
          errorCode: 'ABORTED',
        };
      }
      const approved = await this.deps.isCommandApproved(
        params.toolCall.name,
        params.args,
        params.toolCall.sessionId,
        fingerprint
      );
      // 查询放行缓存期间也可能被取消（与批准同时发生）⇒ 再查一次取消
      if (params.abortController?.signal.aborted) {
        await this._expirePendingApprovalCard(inboxId);
        return {
          ok: false,
          error: 'ABORTED: 等待子调用审批期间程序被取消。',
          errorCode: 'ABORTED',
        };
      }
      if (approved) {
        return null;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await this._expirePendingApprovalCard(inboxId);
        return {
          ok: false,
          error:
            `APPROVAL_REQUIRED: 等待工具 '${params.toolCall.name}' 审批超时` +
            `（${params.timeoutMs}ms）；请改用原生工具调用发起审批。`,
          errorCode: 'APPROVAL_REQUIRED',
          failureKind: 'permission_denied',
        };
      }
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(100, remaining))
      );
    }
  }

  /** 等待超时/取消时把本次审批卡置过期（避免遗留待审批卡；失败仅留痕） */
  protected async _expirePendingApprovalCard(inboxId?: string): Promise<void> {
    if (!inboxId) return;
    try {
      const { inboxManager } =
        await import('@openliri/service/runtime/InboxManager');
      await inboxManager.expireByIds([inboxId]);
    } catch {
      // @ignore-catch — 过期清理失败不影响主流程（卡片随后按 TTL 过期）
    }
  }

  /* ===============================================================
   *  _executeInternal() — 工具执行核心逻辑（原 ChatManager._executeToolInternal）
   * =============================================================== */

  /**
   * T25-07（2026-10-25）：该会话是否被标记为**不可信来源**（渠道入站驱动）。
   *
   * 判定：会话元数据 `origin === 'channel'`（由 `streamMessageToolLoop` 在渠道轮次打标，
   * **只升不降**）。无会话 / 无标记 ⇒ **可信**（桌面 / REPL / CLI 零行为变更）。
   * 只读内存态（同一会话对象），无 DB 往返。
   */
  protected _isUntrustedSession(sessionId?: string): boolean {
    if (!sessionId) return false;
    const session = this.deps.chatSessions.get(sessionId);
    return session?.metadata?.['origin'] === 'channel';
  }

  /** 2026-12-26（DSH sidechat）：该会话是否为只读侧会话 */
  protected _isSideChatSession(sessionId?: string): boolean {
    if (!sessionId) return false;
    const session = this.deps.chatSessions.get(sessionId);
    return session?.metadata?.['sideChat'] === true;
  }
}
