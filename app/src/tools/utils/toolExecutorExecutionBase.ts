/**
 * ToolExecutor 字段与执行/治理基础基类（P3-3 #1824/#1828 自 ToolExecutor.ts 抽出）
 */
import { Tool } from '../types/Tool';
import { ToolResult, createToolResult } from '../types/ToolResult';
import { ToolUseContext } from '../types/ToolUseContext';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import { PermissionMode } from '@openliri/infra/permission/PermissionMode';
import { GovernanceManager } from '@modules/governance/managers/GovernanceManager';
import { ToolHookManager } from '@modules/hooks';
import { ToolHookContext } from '@openliri/hooks/types/ToolHooks';
import { v4 as uuidv4 } from 'uuid';
import { handleError } from '@openliri/infra/error';
import { getToolRegistry } from '../ToolRegistry';
import { TOOL_INPUT_INVALID_ERROR_CODE } from '@openliri/tool-base/utils/ToolUtils';
import { runWithToolDeadline } from '@openliri/tool-base/utils/toolDeadline';
import type {
  ToolExecutionStats,
  ToolExecutionLog,
} from '@openliri/infra/utils/toolContract/ToolTypes';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { Span, SpanStatusCode } from '@opentelemetry/api';
import { toolScopeManager } from '@modules/tool/ToolScopeManager';
import {
  validateToolOutputShape,
  buildOutputSchemaFailureResult,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tools:executor');

export abstract class ToolExecutorExecutionBase {
  abstract validateInput(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{ valid: boolean; error: string | null }>;
  abstract checkPermissions(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{ allowed: boolean; error: string | null }>;
  protected abstract coerceInputIfNeeded(
    tool: Tool,
    input: Record<string, unknown>
  ): { input: Record<string, unknown>; modified: boolean };
  protected abstract performSecurityCheck(
    tool: Tool,
    input: Record<string, unknown>
  ): { safe: boolean; warnings: string[]; errors: string[] };
  protected abstract recordToolExecution(
    toolName: string,
    executionId: string,
    startTime: number,
    success: boolean,
    sessionId?: string
  ): void;

  /** 权限管理器 */
  protected permissionManager: PermissionManager;

  /** 治理管理器 */
  protected governanceManager: GovernanceManager;

  /** Hook管理器 */
  protected hookManager: ToolHookManager;

  /** 执行状态 */
  protected isExecuting: boolean = false;

  /** 中断标志 */
  protected interrupted: boolean = false;

  /** issue #2524：活跃执行的取消控制器集合（interrupt 时真正中止底层运行） */
  protected activeAbortControllers: Set<AbortController> = new Set();

  /** 中止所有活跃执行（供子类 interrupt() 调用） */
  protected abortActiveExecutions(): void {
    for (const controller of this.activeAbortControllers) {
      controller.abort();
    }
  }

  /** 是否启用治理闭环 */
  protected useGovernance: boolean = true;

  /** 是否启用Hook系统 */
  protected useHooks: boolean = true;

  /** CC 并发执行追踪 */
  protected concurrentExecutions: Map<string, Promise<ToolResult>> = new Map();

  /** CC 执行统计 */
  protected executionStats: Map<string, ToolExecutionStats> = new Map();

  /** CC 执行日志 */
  protected executionLogs: Map<string, ToolExecutionLog[]> = new Map();

  /**
   * 构造函数
   * @param permissionManager 权限管理器实例
   * @param governanceManager 治理管理器实例
   * @param useGovernance 是否启用治理闭环
   * @param useHooks 是否启用Hook系统
   */
  constructor(
    permissionManager?: PermissionManager,
    governanceManager?: GovernanceManager,
    useGovernance: boolean = true,
    useHooks: boolean = true
  ) {
    // 2026-11-26：缺省用**进程唯一实例**（规则 API / simulate / 执行链共用同一规则快照）；
    // 自建实例会让两端口径分叉（见 dev_docs/20261126/权限规则同源修复方案-20261126.md）。
    this.permissionManager =
      permissionManager || PermissionManager.getInstance();
    this.governanceManager =
      governanceManager || GovernanceManager.getInstance();
    this.hookManager = ToolHookManager.getInstance();
    this.useGovernance = useGovernance;
    this.useHooks = useHooks;
  }

  /**
   * 执行工具
   * @param tool 工具实例
   * @param input 工具输入
   * @param context 工具使用上下文
   * @param onProgress 进度回调
   * @returns 工具执行结果
   */
  async execute(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: (progress: any) => void
  ): Promise<ToolResult> {
    if (this.concurrentExecutions.size === 0) {
      this.interrupted = false;
    }
    const toolUseId = uuidv4();
    const executionPromise = this.executeInternal(
      tool,
      input,
      context,
      onProgress,
      toolUseId
    );
    this.concurrentExecutions.set(toolUseId, executionPromise);
    try {
      return await executionPromise;
    } finally {
      this.concurrentExecutions.delete(toolUseId);
    }
  }

  private async executeInternal(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress: ((progress: any) => void) | undefined,
    toolUseId: string
  ): Promise<ToolResult> {
    const startTime = Date.now();
    this.isExecuting = true;

    // issue #2524：每次执行独立 AbortController，interrupt() 可真正取消
    const executionAbort = new AbortController();
    this.activeAbortControllers.add(executionAbort);
    const parentSignal = context.abortController?.signal;
    const onParentAbort = () => executionAbort.abort();
    if (parentSignal) {
      if (parentSignal.aborted) executionAbort.abort();
      else
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    context = { ...context, abortController: executionAbort };

    const interruptedResult = (): ToolResult =>
      createToolResult(null, {
        success: false,
        error: 'Execution interrupted',
        metadata: { reason: 'interrupted' },
        newMessages: [
          { role: 'system', content: 'Error: Execution interrupted' },
        ],
      });

    const toolName = tool.name;

    // T1.4: 工具执行包工具级 scope（会话级子 scope），结束自动 dispose。
    // sessionId 缺失（无会话上下文）时跳过，不阻断执行
    const toolScope = context.sessionId
      ? toolScopeManager.startToolScope(context.sessionId)
      : undefined;

    // P2-2: coerce_tool_args — 自动修复 LLM 参数类型偏差
    const coerced = this.coerceInputIfNeeded(tool, input);
    input = coerced.input as Record<string, unknown>;

    const hookContext: ToolHookContext = {
      toolName: toolName,
      toolUseID: toolUseId,
      input: { ...input },
      // F20（2026-11-22）：hooks 上下文同样不得写死 auto（按最保守 default）
      permissionMode: PermissionMode.DEFAULT,
      abortSignal: undefined,
      // P2-7（2026-12-05）：hook 命令与工具同 cwd（会话工作区），不再落进程 cwd
      cwd: context.options?.cwd,
    };

    let tracingSpan: Span | undefined;

    try {
      // 创建 OTel span 用于工具调用链追踪
      const tracing = getOTelTracing();
      const spanAttributes: Record<string, string | number | boolean> = {
        'tool.name': toolName,
        'tool.use_id': toolUseId,
      };
      const safeInputKeys = Object.keys(input).slice(0, 10);
      spanAttributes['tool.input_keys'] = safeInputKeys.join(',');

      tracingSpan = tracing.startSpanOrNoop(`tool.${toolName}`, spanAttributes);

      // 将 traceId 注入上下文，支持子工具链路追踪
      const traceId = tracingSpan.spanContext().traceId;
      context.traceId = traceId;

      // 安全检查
      const securityCheck = this.performSecurityCheck(tool, input);
      if (!securityCheck.safe) {
        tracing.endSpan(
          tracingSpan,
          SpanStatusCode.ERROR,
          'Security check failed'
        );
        const blockedError = `Security check failed: ${securityCheck.errors.join(', ')}`;
        return createToolResult(null, {
          success: false,
          error: blockedError,
          failureKind: 'tool_error',
          // F29（2026-11-22）：机器可读拦截码
          metadata: { reason: 'security_blocked' },
          newMessages: [
            {
              role: 'system',
              content: blockedError,
            },
          ],
        });
      }

      // 显示安全警告
      if (securityCheck.warnings.length > 0) {
        logger.warning('Security warnings', securityCheck.warnings);
      }

      // F16（2026-11-22）：禁用工具在本入口 fail-closed（此前只有 Registry 拦截）。
      const registry = getToolRegistry();
      if (registry.isToolDisabled(tool.name) || tool.isEnabled?.() === false) {
        const disabled = `Tool ${tool.name} is disabled`;
        tracing.endSpan(tracingSpan, SpanStatusCode.ERROR, disabled);
        return createToolResult(null, {
          success: false,
          error: disabled,
          metadata: { reason: 'tool_disabled' },
          newMessages: [{ role: 'system', content: `Error: ${disabled}` }],
        });
      }

      // S7-c（2026-11-29）：hooks 改为**单点执行**（本层唯一 owner）。
      // 治理闭环原先在 `executeWithGovernance` 内再跑一遍 pre/post hooks（同一单例）
      // ⇒ 每次工具调用 hooks 执行两次；且 `updatedInput` 只有治理层在应用。
      // 现由本层承接：updatedInput 直接作用于本次执行输入。
      let effectiveInput = input;
      if (this.useHooks) {
        const preHookResult = await this.executePreToolUseHooks(hookContext);
        if (preHookResult.preventContinuation) {
          tracing.endSpan(
            tracingSpan,
            SpanStatusCode.ERROR,
            'Execution prevented by hook'
          );
          return createToolResult(null, {
            success: false,
            error: 'Execution prevented by hook',
            failureKind: 'tool_error',
            // F29（2026-11-22）：机器可读拦截码
            metadata: { reason: 'hook_blocked' },
            newMessages: [
              {
                role: 'system',
                content: 'Execution prevented by hook',
              },
            ],
          });
        }
        if (preHookResult.updatedInput) {
          effectiveInput = preHookResult.updatedInput;
          hookContext.input = { ...effectiveInput };
        }
      }

      // 快速通道：只读工具跳过治理闭环 + 沙箱，仅保留输入校验和权限检查
      // issue #2185：按本次 input 动态判定，避免写请求误走只读快速通道
      const isFastPath = tool.isReadOnly(input) && !tool.isDestructive?.(input);
      const shouldUseGovernance = this.useGovernance && !isFastPath;

      if (this.interrupted || executionAbort.signal.aborted) {
        tracing.endSpan(
          tracingSpan,
          SpanStatusCode.ERROR,
          'Execution interrupted'
        );
        return interruptedResult();
      }

      let result = shouldUseGovernance
        ? await this.executeWithGovernance(
            tool,
            effectiveInput,
            context,
            startTime,
            onProgress,
            toolUseId
          )
        : await this.executeLegacy(
            tool,
            effectiveInput,
            context,
            startTime,
            onProgress,
            toolUseId
          );

      // issue #2524：工具忽略 abort 时，执行返回后也以 interrupted 为准
      if (this.interrupted || executionAbort.signal.aborted) {
        result = interruptedResult();
      }

      // ─── P1-3 A 档（2026-09-28）：出参运行期校验（仅对显式声明 outputSchema 的工具） ───
      if (result.success !== false) {
        result = this.validateToolOutput(tool, result);
      }

      // 2026-12-12（观测面收尾，INV-EC-O2）：失败判据必须含**工具契约的 `success` 位** ——
      // 只看 `metadata.error` 会把「`success:false` 且错误文案在 `output`」的工具
      // （PlanTool / BroadcastTool / ChannelTool）记成成功（指标失真）。
      // 判据与上方出参校验（`result.success !== false`）、`classifyToolError` 同口径。
      // 2026-12-28：先算统一成功位，再分别用于 post-hook 与指标/span（避免 schema
      // 失败被 hook 当成功，也避免 result.error 被忽略）。
      const resultSuccess = result.success !== false && !result.metadata?.error;
      const resultErrorText =
        typeof result.metadata?.error === 'string'
          ? result.metadata.error
          : typeof result.error === 'string'
            ? result.error
            : typeof result.output === 'string'
              ? result.output
              : undefined;

      if (this.useHooks) {
        hookContext.output = result.data;
        hookContext.error = resultErrorText;
        await this.executePostToolUseHooks(hookContext, resultSuccess);
      }

      const failureText = resultErrorText;
      const success = resultSuccess;

      // 记录执行结果到 span
      tracingSpan.setAttribute('tool.success', success);
      tracingSpan.setAttribute('tool.duration_ms', Date.now() - startTime);
      if (!success) {
        tracing.endSpan(
          tracingSpan,
          SpanStatusCode.ERROR,
          failureText ?? '工具返回 success:false'
        );
      } else {
        tracing.endSpan(tracingSpan, SpanStatusCode.OK);
      }

      this.recordToolExecution(
        toolName,
        toolUseId,
        startTime,
        success,
        context.sessionId
      );
      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      handleError(error, {
        module: 'tools:executor',
        action: 'execute',
      });

      if (this.useHooks) {
        hookContext.error = errorMessage;
        await this.executePostToolUseHooks(hookContext, false);
      }

      this.recordToolExecution(
        toolName,
        toolUseId,
        startTime,
        false,
        context.sessionId
      );

      // 关闭 OTel span（如有），记录错误
      if (tracingSpan) {
        try {
          const tracing = getOTelTracing();
          tracing.recordError(
            tracingSpan,
            error instanceof Error ? error : new Error(errorMessage)
          );
          tracing.endSpan(tracingSpan, SpanStatusCode.ERROR, errorMessage);
        } catch (err) {
          // @ignore-catch — OTel span 错误不影响主流程
        }
      }

      return createToolResult(null, {
        newMessages: [
          {
            role: 'system',
            content: `Error: ${errorMessage}`,
          },
        ],
      });
    } finally {
      this.isExecuting = false;
      this.activeAbortControllers.delete(executionAbort);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      if (this.concurrentExecutions.size <= 1) {
        this.interrupted = false;
      }
      if (toolScope) {
        await toolScopeManager.endToolScope(toolScope);
      }
    }
  }

  /**
   * 执行PreToolUse Hooks
   * @param context Hook上下文
   * @returns 执行结果
   */
  protected async executePreToolUseHooks(context: ToolHookContext): Promise<{
    preventContinuation: boolean;
    stopReason?: string;
    updatedInput?: Record<string, unknown>;
  }> {
    const result: {
      preventContinuation: boolean;
      stopReason?: string;
      updatedInput?: Record<string, unknown>;
    } = {
      preventContinuation: false,
      updatedInput: undefined,
    };

    try {
      for await (const yieldValue of this.hookManager.executePreToolUseHooks(
        context
      )) {
        switch (yieldValue.type) {
          case 'preventContinuation':
            result.preventContinuation = yieldValue.shouldPreventContinuation;
            break;
          case 'stopReason':
            result.stopReason = yieldValue.stopReason;
            break;
          case 'hookUpdatedInput':
            result.updatedInput = yieldValue.updatedInput;
            break;
          // S7-c（2026-11-29）：hook 的 deny 语义原由 GovernanceManager.canExecute 承接；
          // hooks 收敛到本层单点执行后，在这里判定（行为保持：deny 即阻断）。
          case 'hookPermissionResult':
            if (yieldValue.permissionBehavior === 'deny') {
              result.preventContinuation = true;
              result.stopReason = yieldValue.reason ?? 'Hook denied';
            }
            break;
          case 'stop':
            result.preventContinuation = true;
            break;
        }
      }
    } catch (error) {
      await handleError(error, {
        module: 'tools:executor',
        action: 'executePreToolUseHooks',
      });
    }

    return result;
  }

  /**
   * 执行PostToolUse或PostToolUseFailure Hooks
   * @param context Hook上下文
   * @param isSuccess 是否成功
   */
  protected async executePostToolUseHooks(
    context: ToolHookContext,
    isSuccess: boolean
  ): Promise<void> {
    try {
      if (isSuccess) {
        for await (const _ of this.hookManager.executePostToolUseHooks(
          context
        )) {
        }
      } else {
        for await (const _ of this.hookManager.executePostToolUseFailureHooks(
          context
        )) {
        }
      }
    } catch (error) {
      await handleError(error, {
        module: 'tools:executor',
        action: 'executePostToolUseHooks',
      });
    }
  }

  /**
   * P1-3 A 档（2026-09-28）：**出参运行期校验**（薄封装，逻辑在导出的纯函数里以便单测）。
   *
   * 只在工具**显式声明** `outputSchema` 时生效（未声明者完全不受影响）；
   * 失败按 fail-closed 转为结构化失败结果（`data:null` / `success:false` / 错误码）。
   */
  protected validateToolOutput(tool: Tool, result: ToolResult): ToolResult {
    const detail = validateToolOutputShape(tool, result);
    if (!detail) return result;
    logger.warning(
      `[P1-3] ${tool.name} 出参未通过 outputSchema 校验（fail-closed）：${detail}`
    );
    return buildOutputSchemaFailureResult(tool.name, detail, result);
  }

  /**
   * 使用治理闭环执行工具
   * @param tool 工具实例
   * @param input 工具输入
   * @param context 工具使用上下文
   * @param startTime 开始时间
   * @param onProgress 进度回调
   * @param toolUseId 工具使用ID
   * @returns 工具执行结果
   */
  protected async executeWithGovernance(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext,
    startTime: number,
    onProgress?: (progress: any) => void,
    toolUseId?: string
  ): Promise<ToolResult> {
    const validationResult = await this.validateInput(tool, input, context);
    if (!validationResult.valid) {
      // P2-11: 使用 ToolInputSelfCorrector 生成结构化修正提示
      let correctionHint = `Error: ${validationResult.error}`;
      try {
        const { getToolInputSelfCorrector } =
          await import('../ToolInputSelfCorrector');
        const corrector = getToolInputSelfCorrector();
        if (corrector.shouldRetry(1)) {
          const toolParams =
            (
              tool.getInfo?.()?.params as Array<{ name: string }> | undefined
            )?.map((p: { name: string }) => p.name) ?? [];
          const result = corrector.generateCorrectionMessage(
            tool.name,
            JSON.stringify(input),
            validationResult.error || 'Unknown validation error',
            toolParams,
            1
          );
          correctionHint = result.correctionHint;
        }
      } catch (err) {
        handleError(err, {
          module: 'tools:executor',
          action: 'coerceInput',
        });
      }
      return createToolResult(null, {
        success: false,
        failureKind: 'tool_error',
        error: validationResult.error ?? 'Invalid tool input',
        metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
        newMessages: [
          {
            role: 'system',
            content: correctionHint,
          },
        ],
      });
    }

    if (this.interrupted || context.abortController?.signal.aborted) {
      return createToolResult(null, {
        success: false,
        error: 'Execution interrupted',
        metadata: { reason: 'interrupted' },
        newMessages: [
          { role: 'system', content: 'Error: Execution interrupted' },
        ],
      });
    }

    const finalToolUseId = toolUseId || uuidv4();

    const governanceContext = {
      toolUseId: finalToolUseId,
      toolName: tool.name,
      input,
      // F20（2026-11-22）：不得写死 auto；按会话档位（`policyContext.permissionMode`，
      // A2-a 起存在）评估，缺省回落最保守 `default`，避免 plan / dontAsk 会话被当作 auto 放宽。
      // S7-c（2026-11-29）：治理判定据此构造 `PermissionContext`（原为进程默认档）。
      permissionMode:
        (context.policyContext?.permissionMode as PermissionMode | undefined) ??
        'default',
      sessionId: context.sessionId,
      abortSignal: undefined,
    };

    const governanceResult = await this.governanceManager.executeWithGovernance(
      tool,
      governanceContext,
      async (finalInput: Record<string, unknown>) => {
        // F15（2026-11-22）：治理路径同样受统一超时约束
        return await runWithToolDeadline(
          (controller) =>
            tool.execute(finalInput, {
              ...context,
              abortController: controller,
            }),
          {
            parentSignal: context.abortController?.signal,
            onTimeout: (timeoutMs) =>
              logger.warn('工具执行超时，已取消底层执行', {
                toolName: tool.name,
                timeoutMs,
              }),
          }
        );
      }
    );

    if (!governanceResult.success) {
      return createToolResult(null, {
        newMessages: [
          {
            role: 'system',
            content: `Error: ${governanceResult.error || 'Execution failed'}`,
          },
        ],
      });
    }

    return governanceResult.output as ToolResult;
  }

  /**
   * 原有执行流程（不使用治理闭环）
   * @param tool 工具实例
   * @param input 工具输入
   * @param context 工具使用上下文
   * @param startTime 开始时间
   * @param onProgress 进度回调
   * @param toolUseId 工具使用ID
   * @returns 工具执行结果
   */
  protected async executeLegacy(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext,
    startTime: number,
    onProgress?: (progress: any) => void,
    toolUseId?: string
  ): Promise<ToolResult> {
    const validationResult = await this.validateInput(tool, input, context);
    if (!validationResult.valid) {
      // P2-11: 使用 ToolInputSelfCorrector 生成结构化修正提示（legacy 路径）
      let correctionHint = `Error: ${validationResult.error}`;
      try {
        const { getToolInputSelfCorrector } =
          await import('../ToolInputSelfCorrector');
        const corrector = getToolInputSelfCorrector();
        if (corrector.shouldRetry(1)) {
          const toolParams =
            (
              tool.getInfo?.()?.params as Array<{ name: string }> | undefined
            )?.map((p: { name: string }) => p.name) ?? [];
          const result = corrector.generateCorrectionMessage(
            tool.name,
            JSON.stringify(input),
            validationResult.error || 'Unknown validation error',
            toolParams,
            1
          );
          correctionHint = result.correctionHint;
        }
      } catch (err) {
        handleError(err, {
          module: 'tools:executor',
          action: 'coerceInputLegacy',
        });
      }
      return createToolResult(null, {
        success: false,
        failureKind: 'tool_error',
        error: validationResult.error ?? 'Invalid tool input',
        metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
        newMessages: [
          {
            role: 'system',
            content: correctionHint,
          },
        ],
      });
    }

    const permissionResult = await this.checkPermissions(tool, input, context);
    if (!permissionResult.allowed) {
      return createToolResult(null, {
        newMessages: [
          {
            role: 'system',
            content: `Error: ${permissionResult.error || 'Permission denied'}`,
          },
        ],
      });
    }

    if (this.interrupted || context.abortController?.signal.aborted) {
      return createToolResult(null, {
        success: false,
        error: 'Execution interrupted',
        metadata: { reason: 'interrupted' },
        newMessages: [
          { role: 'system', content: 'Error: Execution interrupted' },
        ],
      });
    }

    // F15（2026-11-22）：遗留路径同样受统一超时约束
    const result = await runWithToolDeadline(
      (controller) =>
        tool.execute(input, { ...context, abortController: controller }),
      {
        parentSignal: context.abortController?.signal,
        onTimeout: (timeoutMs) =>
          logger.warn('工具执行超时，已取消底层执行', {
            toolName: tool.name,
            timeoutMs,
          }),
      }
    );

    return result;
  }

  /**
   * 验证输入
   * @param tool 工具实例
   * @param input 工具输入
   * @param context 工具使用上下文
   * @returns 验证结果
   */
}
