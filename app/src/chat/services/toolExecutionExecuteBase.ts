// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ToolExecutionService 主执行基类（自 ToolExecutionService.ts 按职责拆分）。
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
import { ToolExecutionSubcallBase } from './toolExecutionSubcallBase';

const logger = getLogger('chat:toolExecution');

export abstract class ToolExecutionExecuteBase extends ToolExecutionSubcallBase {
  constructor(deps: ToolExecutionDeps) {
    super(deps);
  }

  protected abstract notifyRecreatedSessionWorkspace(
    sessionId: string,
    workspacePath: string
  ): Promise<void>;
  protected abstract notifyInvalidSessionWorkspace(
    sessionId: string,
    workspacePath: string
  ): Promise<void>;

  protected async _executeInternal(
    toolCall: ToolCall,
    // 2026-08-24 进度链路打通：透传 onProgress 到 registry.executeTool → tool.execute
    onProgress?: (progress: {
      toolUseID: string;
      data: Record<string, unknown>;
    }) => void,
    visibleToolNames?: readonly string[],
    extraAbortSignal?: AbortSignal
  ): Promise<ToolResult> {
    const normalizedToolCall = {
      id: toolCall.id,
      name: toolCall.name,
      arguments: toolCall.arguments as Record<string, unknown>,
    };

    // ── 本地查询工具（T3，2026-11-17：实现外移 `./localQueryTools`，行为逐字保留）──
    const localQueryResult = await tryHandleLocalQueryTool(normalizedToolCall, {
      sessionLookup: this.deps.sessionLookup,
      currentSessionId: this.deps.currentSessionId,
    });
    if (localQueryResult) return localQueryResult;

    // ── 预检守卫（T3 stage 2，2026-11-17：实现外移 `./toolPreflight`，行为逐字保留）──
    // 顺序不变：渠道来源 Taint（不可信输入）→ 用户「拒绝」终态，均先于权限链。
    const preflightResult = evaluateToolPreflight({
      toolCall,
      isUntrustedSession: () => this._isUntrustedSession(toolCall.sessionId),
      isSideChatSession: () => this._isSideChatSession(toolCall.sessionId),
    });
    if (preflightResult) return preflightResult;

    // ── 未知工具 fail-fast（2026-12-25，真机 session_my00p24cd8447b8152）──
    // 模型误调不存在的工具时，ToolRegistry 会返回 not_found；若先走权限链，
    // 同参数重试触发「非幂等重试」规则会为注定失败的工具发一张审批白卡。
    // 因此在权限/审批之前先查工具是否存在，未知工具直接如实返回 not_found。
    const registryProbe = this.deps.getToolRegistry() as {
      getTool?: (name: string) => unknown;
    } | null;
    if (registryProbe && typeof registryProbe.getTool === 'function') {
      let registeredTool: unknown = true;
      try {
        registeredTool = registryProbe.getTool(normalizedToolCall.name);
      } catch {
        // @ignore-catch — 探测异常时交回原执行入口，避免把加载失败误报成未知工具
      }
      if (!registeredTool) {
        const notFound = `Tool ${normalizedToolCall.name} not found`;
        logger.warn('executeTool: 未知工具直接拒绝（不进入权限/审批链）', {
          toolName: normalizedToolCall.name,
          toolCallId: toolCall.id,
          sessionId: toolCall.sessionId,
        });
        return {
          toolCallId: toolCall.id,
          toolName: normalizedToolCall.name,
          result: null,
          error: notFound,
          failureKind: 'not_found',
        };
      }
    }

    // ── 权限检查（T3 stage 3，2026-11-17：实现外移 `./permissionGate`，行为逐字保留）──
    // 四条出口（ask 已批准 / ask 待审批 / ask 审批通道不可用 / DENY）与判上下文透传均不变。
    // P2-6（2026-12-05）：先解析本次执行的 cwd —— 权限层判定相对路径/越界时与实际执行同源，
    // 不再用 `workspaceRoots[0]` 代替（多根 / worktree 隔离下两者可能不同）。
    const sessionWorkspacePath = this.deps.getSessionWorkspacePath(
      toolCall.sessionId
    );
    const cwdDecision = resolveToolCwd(sessionWorkspacePath, undefined, {
      sessionId: toolCall.sessionId,
    });
    // B1（2026-12-06，INV-EC-A2）：严格工作区边界**前置**预检 —— 越界调用不再进入权限链、
    // 不提交"批准后仍会被边界否决"的工具审批卡（避免白卡 + 双重审批）。
    // 非严格会话 / 未越界 / dontAsk / 图像输入工具 ⇒ null，行为零变更。
    const permissionManager = this.deps.getPermissionManager() as
      | ToolPermissionPort
      | null
      | undefined;
    if (permissionManager) {
      const boundaryPrecheck = await precheckWorkspaceBoundaryBeforePermission({
        toolCall,
        args: normalizedToolCall.arguments,
        sessionWorkspacePath: sessionWorkspacePath ?? undefined,
        permissionMode: resolveEffectiveMode(
          this.deps.getSessionPermissionMode?.(toolCall.sessionId),
          permissionManager.getMode?.() ?? PermissionMode.DEFAULT
        ),
        deps: this._workspaceBoundaryDeps(),
      });
      if (boundaryPrecheck) return boundaryPrecheck;
    }
    const permissionGate = await this._applyPermissionGate({
      toolCall,
      args: normalizedToolCall.arguments,
      executionCwd: cwdDecision.cwd,
    });
    if (permissionGate.result) return permissionGate.result;
    // P3（2026-11-07，方案 §2.3-4）：会话权限档自动放行的来源（供下方稳态日志标注）
    const permissionAutoInfo = permissionGate.autoInfo;
    // Q3（2026-11-28）：本次生效的权限档（与权限判定同源）—— 供工具内 ask 分派
    const effectivePermissionMode = permissionGate.effectivePermissionMode;

    // 排查 J-1.4：权限通过（含放行缓存命中）后继续执行——记录 sessionId 是否透传（BashTool 放行缓存依赖）
    // P2-1（2026-11-04）：这是"一切正常"的逐工具稳态日志（实测 2 039 条）⇒ debug；
    // 拒绝/审批/异常路径各自仍打 warn/error，安全信号不降级。
    logger.debug('executeTool: 权限通过，继续执行', {
      toolName: normalizedToolCall.name,
      toolCallId: toolCall.id,
      sessionId: toolCall.sessionId,
      // P3（2026-11-07，方案 §2.3-4）：标注「自动放行」来源，避免与用户批准混同
      ...(permissionAutoInfo ?? {}),
    });

    // ── 回滚：文件操作前追踪（T3 stage 5，2026-11-17：实现外移 `./rollbackTracker`）──
    // 2026-11-21：改为 **await** —— 集成要在工具写入前落 pre-image 备份（undo 的内容唯一来源）；
    // 备份失败只记日志、不阻断执行（catch 在 `trackFileOpBeforeExecute` 内部）。
    await trackFileOpBeforeExecute({
      toolCall,
      args: normalizedToolCall.arguments,
      deps: {
        rollbackIntegrations: this.deps.rollbackIntegrations,
        getSession: (sessionId) =>
          this.deps.sessionGateway.getSession(sessionId),
        getRunningStep: (sessionId) =>
          taskOrchestrator.getRunningStepForSession(sessionId),
        // 2026-11-28：相对路径按工具 cwd 解析（与 `file_write` 的 `resolveFilePath` 同源），
        // 否则 pre-image/undo 会落到进程 cwd 而不是模型真实写入的位置
        getToolBaseDir: (sessionId) =>
          this.deps.getSessionWorkspacePath(sessionId) ?? resolveProjectRoot(),
      },
    });

    // ── 图像路径校验（T3 stage 4，2026-11-17：实现外移 `./imagePathGuard`，行为逐字保留）──
    // inputPath 补全 / 最接近路径修正 / 无参照拒绝 三段均不变；修正结果回填入参。
    const imageGuard = await guardImageInputPath({
      toolCall,
      args: normalizedToolCall.arguments,
      deps: {
        imageContextService: this.deps.imageContextService,
        getSession: (sessionId) => this.deps.chatSessions.get(sessionId),
        // P1-2（2026-11-28）：工作区内图件放行（模型自己写出的 SVG 等可被 image 工具读回）
        getSessionWorkspacePath: (sessionId) =>
          this.deps.getSessionWorkspacePath(sessionId),
      },
    });
    if (imageGuard.result) return imageGuard.result;
    if (imageGuard.patchedArgs) {
      normalizedToolCall.arguments = imageGuard.patchedArgs;
    }

    // ── 工具执行 ──
    if (this.deps.getToolRegistry()) {
      try {
        // R3（2026-09-21）：取本会话的流式中断控制器（见 `ToolExecutionDeps` 说明）
        const sessionAbortController = this.deps.getSessionAbortController?.(
          toolCall.sessionId
        );
        let effectiveAbortController = sessionAbortController;
        if (extraAbortSignal) {
          const combined = new AbortController();
          const forwardAbort = (signal: AbortSignal) => {
            if (combined.signal.aborted) return;
            combined.abort(signal.reason);
          };
          if (extraAbortSignal.aborted) {
            forwardAbort(extraAbortSignal);
          } else {
            extraAbortSignal.addEventListener(
              'abort',
              () => forwardAbort(extraAbortSignal),
              { once: true }
            );
          }
          if (sessionAbortController) {
            if (sessionAbortController.signal.aborted) {
              forwardAbort(sessionAbortController.signal);
            } else {
              sessionAbortController.signal.addEventListener(
                'abort',
                () => forwardAbort(sessionAbortController.signal),
                { once: true }
              );
            }
          }
          effectiveAbortController = combined;
        }
        // G8（2026-11-03）：会话工作区不可用 ⇒ 首次向事件流投影一条系统提示。
        // 修复前只写 `logger.warning`，用户看不到「项目路径失效」才是根因（导出记录里
        // 用户与模型都在猜 `cmd.exe` 缺失）。去重由 `toolCwdScope` 按（会话, 路径）完成。
        if (
          toolCall.sessionId &&
          cwdDecision.shouldNotifyInvalidWorkspace &&
          cwdDecision.invalidSessionWorkspace
        ) {
          await this.notifyInvalidSessionWorkspace(
            toolCall.sessionId,
            cwdDecision.invalidSessionWorkspace
          );
        }
        // 2026-11-03 P0：目录已被自动重建 ⇒ 首次投影一条提示（用户需知道"原内容可能已丢失"）
        if (
          toolCall.sessionId &&
          cwdDecision.shouldNotifyRecreatedWorkspace &&
          cwdDecision.recreatedSessionWorkspace
        ) {
          await this.notifyRecreatedSessionWorkspace(
            toolCall.sessionId,
            cwdDecision.recreatedSessionWorkspace
          );
        }
        const planWorkMode =
          this.deps.getSessionWorkMode?.(toolCall.sessionId) === 'plan'
            ? ('plan' as const)
            : undefined;
        const context = {
          toolUseId: normalizedToolCall.id,
          sessionId: toolCall.sessionId,
          ...(this.deps.updateSessionWorkspace && toolCall.sessionId
            ? {
                updateSessionWorkspace: (workspacePath: string) =>
                  this.deps.updateSessionWorkspace!(
                    toolCall.sessionId!,
                    workspacePath
                  ),
              }
            : {}),
          // PTC：本轮模型可见工具面（供 code_run 冻结 pinned 快照）
          ...(visibleToolNames ? { visibleToolNames } : {}),
          // PTC Phase 3：工作区快照（子调用前比对，切换即中止程序）
          workspaceSnapshot: {
            ...(sessionWorkspacePath
              ? { workspacePath: sessionWorkspacePath }
              : {}),
            workspaceRoots:
              this.deps.getSessionWorkspaceRoots?.(toolCall.sessionId) ?? [],
          },
          // Q3（2026-11-28）：`bypass` 档把"已自动放行"透传给工具 —— 工具内的 **ask 级**
          // 拦截（requireApproval）随之跳过；deny / 硬拦截一律照跑（工具侧既有实现）。
          // 其余档位不注入（`dontAsk` 不得自动执行需要确认的操作）。
          // 2026-12-28：仅 Plan 模式注入 workMode（供工作流内层工具复用边界）；
          // do 模式保持原有 policyContext 形状（不改变 ToolRegistry 默认回退）。
          ...(effectivePermissionMode === 'bypass' || planWorkMode
            ? {
                policyContext: {
                  ...(effectivePermissionMode === 'bypass'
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
          // PR-3a（2026-10-23）：注入本次执行的沙箱信号（审批卡证据；PR-3b 的豁免判定读它）。
          // 无隔离证据 ⇒ `mode: 'none'`（fail-closed，不当成"沙箱内已放行"）；
          // 文件类工具在隔离工作区执行时按 `modeHint` 如实上报（与权限判定同口径）。
          sandbox: resolveSandboxExecutionSignal({
            modeHint: resolveFileIoToolModeHint(
              this._resolveRegisteredTool(normalizedToolCall.name)?.sandboxLevel
            ),
            ...(this.deps.getSessionSandboxPermissionLevel?.(toolCall.sessionId)
              ? {
                  permissionLevel: this.deps.getSessionSandboxPermissionLevel(
                    toolCall.sessionId
                  ),
                }
              : {}),
          }),
          options: {
            cwd: cwdDecision.cwd,
            workspaceId: this.deps.getSessionWorkspaceId(toolCall.sessionId),
            // R05-012：整份 env 经统一出入口取快照（浅拷贝；消费方为 `{...process.env, ...options.env}`
            // 合并用法，语义等价且不会被工具经该引用改写进程环境）
            env: configManager.envSnapshot(),
          },
          // B1：注入会话级文件状态缓存（FileReadTool 记录 / FileEditTool 校验新鲜度）
          readFileState: this.getReadFileStateCache(toolCall.sessionId),
          // R3（2026-09-21）：注入**会话级**中断控制器 —— 用户点"停止"时
          // `ChatManager._sessionAbortControllers.get(sid).abort()` 由此一路传导到
          // 工具内部（AgentTool 并行批次据它短路未投递的 worker、中止在飞的 worker）。
          // 取不到（无会话 / 非流式调用）时**不注入**：宁缺勿造假 controller ——
          // `getEmptyToolUseContext()` 那种"new 一个没人 abort 的 controller"正是
          // 桥接空转的成因，禁止在此复刻。
          ...(effectiveAbortController
            ? { abortController: effectiveAbortController }
            : {}),
        };

        // ── 工作区严格边界（T3 stage 6，2026-11-17：实现外移 `./workspaceBoundaryGuard`）──
        // 越界判定（单根/多根灰度）、工作区失效 fail-fast、审批卡与分型口径均不变。
        const boundaryBlock = await guardWorkspaceBoundary({
          toolCall,
          args: normalizedToolCall.arguments,
          sessionWorkspacePath: sessionWorkspacePath ?? undefined,
          deps: this._workspaceBoundaryDeps(),
        });
        if (boundaryBlock) return boundaryBlock;

        const registry = this.deps.getToolRegistry() as unknown as {
          executeTool: (
            params: { toolName: string; input: Record<string, unknown> },
            context: {
              toolUseId: string;
              options: Record<string, unknown>;
            },
            // 2026-08-24 进度链路打通：registry.executeTool 透传 onProgress
            onProgress?: (progress: {
              toolUseID: string;
              data: Record<string, unknown>;
            }) => void
          ) => Promise<{
            data?: unknown;
            error?: string;
            metadata?: { error?: string };
            output?: string;
            status?: string;
            // 工具契约的成功位：`false` = 失败（2026-12-12：失败文案解析见 `./toolFailureText`）
            success?: boolean;
            requireApproval?: boolean;
            approvalReason?: string;
            // LRO-09：工具侧的结构化失败分类（如 BashTool 预处理 ⇒ safety_blocked）
            failureKind?: ToolFailureKind;
            // T-11 Phase B1：工具结果图片引用（受管文件，不内联 base64）
            images?: ToolResultImage[];
          }>;
        };
        const toolResult = await registry.executeTool(
          {
            toolName: normalizedToolCall.name,
            input: normalizedToolCall.arguments,
          },
          context,
          onProgress
        );

        // 工具返回"需要审批"（T3 stage 7，2026-11-17：实现外移 `./toolApprovalOutcome`）
        // 已批准指纹复跑 / 提交审批卡 / 提交失败回传工具错误，三段口径不变。
        const approvalOutcome = await resolveToolApprovalOutcome({
          toolCall,
          args: normalizedToolCall.arguments,
          toolResult,
          // Q3（2026-11-28）：工具内 ask 按生效权限档分派（bypass 直接执行 / dontAsk 不建卡）
          ...(effectivePermissionMode
            ? { permissionMode: effectivePermissionMode }
            : {}),
          executeAgain: () =>
            registry.executeTool(
              {
                toolName: normalizedToolCall.name,
                input: normalizedToolCall.arguments,
              },
              context,
              onProgress
            ),
          deps: {
            isCommandApproved: (name, callArgs, sessionId, fingerprint) =>
              this.deps.isCommandApproved(
                name,
                callArgs,
                sessionId,
                fingerprint
              ),
            submitToolApproval: (
              name,
              callArgs,
              sessionId,
              toolCallId,
              reason,
              scope,
              snapshot
            ) =>
              this.deps.submitToolApproval(
                name,
                callArgs,
                sessionId,
                toolCallId,
                reason,
                scope,
                snapshot
              ),
            resolveRegisteredTool: (name) => this._resolveRegisteredTool(name),
            awaitingApprovalStatus: TRANSIENT_AWAITING_APPROVAL,
          },
        });
        if (approvalOutcome) return approvalOutcome;

        // 失败文案（唯一实现 = `./toolFailureText`，2026-12-12）：
        // `success:false` 也是失败 —— 此前只看 `error`/`metadata.error`，把失败文案写在
        // `output` 的工具（PlanTool / BroadcastTool / ChannelTool）会被下游判成 success（INV-EC-O2）。
        const error = resolveToolFailureText(
          normalizedToolCall.name,
          toolResult
        );

        // 注册图像工具输出路径 + 媒体交付事件
        // （T3 stage 7，2026-11-17：实现外移 `./imageResultRegistration`，判据口径不变）
        registerImageToolResults({
          toolCall,
          args: normalizedToolCall.arguments,
          resultData: toolResult.data as Record<string, unknown> | undefined,
          hasError: Boolean(error),
          deps: { imageContextService: this.deps.imageContextService },
          // P2-5（2026-12-05）：glob/FileSearch 无 path 参数时的目录基准 = 实际执行 cwd
          cwd: cwdDecision.cwd,
        });

        return {
          toolCallId: toolCall.id,
          toolName: normalizedToolCall.name,
          result: toolResult.data,
          error,
          metadata: toolResult.metadata as Record<string, unknown> | undefined,
          // LRO-09：工具在结构化拒绝处写入的分类（如 BashTool 预处理 ⇒ safety_blocked）随结果透传
          failureKind: toolResult.failureKind,
          ...(toolResult.images?.length ? { images: toolResult.images } : {}),
        };
      } catch (error) {
        handleError(error, {
          module: 'chat:toolExecution',
          action: '工具执行失败',
          context: {
            toolCallId: toolCall.id,
            toolName: normalizedToolCall.name,
          },
        }).catch(() => {});
        return {
          toolCallId: toolCall.id,
          toolName: normalizedToolCall.name,
          result: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } else if (this.deps.getToolIntegration()) {
      try {
        return this.deps.getToolIntegration()!.executeTool(toolCall);
      } catch (error) {
        return {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          result: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } else {
      throw new AppError(
        'No tool integration or tool registry initialized',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }
}
