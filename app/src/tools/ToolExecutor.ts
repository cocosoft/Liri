/**
 * 工具执行器
 * 负责工具的执行、权限检查、输入验证等功能
 */
import { Tool } from './types/Tool';
import { ToolResult, createToolResult } from './types/ToolResult';
import { ToolUseContext } from './types/ToolUseContext';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
// P1（2026-11-04）：判定唯一出口（归一为 PolicyDecision）
import { resolvePolicy } from '@openliri/infra/permission';
import { PermissionMode } from '@openliri/infra/permission/PermissionMode';
import { GovernanceManager } from '@modules/governance/managers/GovernanceManager';
import { ToolHookManager } from '@modules/hooks';
import { ToolHookContext } from '@openliri/hooks/types/ToolHooks';
import { v4 as uuidv4 } from 'uuid';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { tryCoerceToolArgs } from './ToolArgCoercer.js';
import type { ToolSchema } from './ToolArgCoercer.js';
import {
  findMissingRequiredParams,
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';
// F15/F16（2026-11-22）：统一超时 + 禁用工具 fail-closed（与 ToolRegistry 同源）
import { getToolRegistry } from './ToolRegistry';
import { runWithToolDeadline } from './utils/toolDeadline';

const logger = getLogger('tools:executor');
import {
  preExecutionCheck,
  isPathTraversal,
  sanitizePath,
} from '@openliri/infra/security';
import type { ToolExecutionStats, ToolExecutionLog } from './types/ToolTypes';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { Span, SpanStatusCode } from '@opentelemetry/api';
import { toolScopeManager } from '@modules/tool/ToolScopeManager';
// P2-1（2026-11-22，G5）：出参校验下沉为独立纯函数（ToolExecutor / ToolRegistry / LRO 共用）。
// 保留本地 import + 对外 re-export ⇒ 本类调用与既有单测 import 路径零改动。
import {
  validateToolOutputShape,
  buildOutputSchemaFailureResult,
} from './outputSchemaValidation';
export {
  validateToolOutputShape,
  buildOutputSchemaFailureResult,
} from './outputSchemaValidation';

export interface ToolResultBlock {
  toolCallId: string;
  toolName: string;
  result: unknown;
  error: string | null;
  output: string;
  executionTime: number;
}

/**
 * 工具执行器类
 */
export class ToolExecutor {
  /** 权限管理器 */
  private permissionManager: PermissionManager;

  /** 治理管理器 */
  private governanceManager: GovernanceManager;

  /** Hook管理器 */
  private hookManager: ToolHookManager;

  /** 执行状态 */
  private isExecuting: boolean = false;

  /** 中断标志 */
  private interrupted: boolean = false;

  /** 是否启用治理闭环 */
  private useGovernance: boolean = true;

  /** 是否启用Hook系统 */
  private useHooks: boolean = true;

  /** CC 并发执行追踪 */
  private concurrentExecutions: Map<string, Promise<ToolResult>> = new Map();

  /** CC 执行统计 */
  private executionStats: Map<string, ToolExecutionStats> = new Map();

  /** CC 执行日志 */
  private executionLogs: Map<string, ToolExecutionLog[]> = new Map();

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
    this.interrupted = false;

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
        return createToolResult(null, {
          // F29（2026-11-22）：机器可读拦截码
          metadata: { reason: 'security_blocked' },
          newMessages: [
            {
              role: 'system',
              content: `Security check failed: ${securityCheck.errors.join(', ')}`,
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
      const isFastPath = tool.isReadOnly() && !tool.isDestructive?.();
      const shouldUseGovernance = this.useGovernance && !isFastPath;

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
      const resultSuccess =
        result.success !== false && !result.metadata?.error;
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
      this.interrupted = false;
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
  private async executePreToolUseHooks(context: ToolHookContext): Promise<{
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
  private async executePostToolUseHooks(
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
  private validateToolOutput(tool: Tool, result: ToolResult): ToolResult {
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
  private async executeWithGovernance(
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
          await import('./ToolInputSelfCorrector');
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
  private async executeLegacy(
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
          await import('./ToolInputSelfCorrector');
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
  async validateInput(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{ valid: boolean; error: string | null }> {
    if (tool.validateInput) {
      try {
        const validationResult = tool.validateInput(input);
        if (!validationResult.result) {
          return {
            valid: false,
            error: validationResult.message || 'Input validation failed',
          };
        }
      } catch (error) {
        // @ignore-catch — 输入校验失败属于正常控制流
        return {
          valid: false,
          error:
            error instanceof Error ? error.message : 'Input validation error',
        };
      }
    }

    // 2026-12-28（#1617）：与模型可见 schema 同源的统一约束校验（type/enum/边界/items）
    const schemaValidation = ToolUtils.validateInput(tool, input);
    if (!schemaValidation.valid) {
      return {
        valid: false,
        error: schemaValidation.error,
      };
    }

    const missingParams = findMissingRequiredParams(tool.params, input);
    if (missingParams.length > 0) {
      return {
        valid: false,
        error: `Missing required parameter: ${missingParams[0]}`,
      };
    }

    return {
      valid: true,
      error: null,
    };
  }

  /**
   * 检查权限
   * @param tool 工具实例
   * @param input 工具输入
   * @param context 工具使用上下文
   * @returns 权限结果
   */
  async checkPermissions(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{ allowed: boolean; error: string | null }> {
    if (tool.checkPermissions) {
      try {
        const permissionResult = await tool.checkPermissions(input, context);
        // 工具级 check 只能**收紧**：allow 之后仍要过通用判定（P0，2026-11-04）。
        // 历史上 `buildTool` 默认注入 `() => allow`，而本方法见 allow 即返回 ⇒ 通用权限链
        // 对每个 built 工具都被跳过；默认值已移除，这里保留"不因单方 allow 短路"的语义。
        if (permissionResult.behavior !== 'allow') {
          return {
            allowed: false,
            error: permissionResult.reason || 'Permission denied',
          };
        }
      } catch (error) {
        // @ignore-catch — 权限检查失败属于正常控制流
        return {
          allowed: false,
          error:
            error instanceof Error ? error.message : 'Permission check error',
        };
      }
    }

    try {
      // P1（2026-11-04）：判定出口收敛到 `resolvePolicy`（唯一 `PolicyDecision` 形状 + evidence）。
      // 链本身（9 档模式 → 规则 → 风险默认）仍只有一份实现，此处只做归一。
      const decision = await resolvePolicy(this.permissionManager, {
        toolOrName: tool.name,
        input,
      });

      if (decision.effect === 'deny') {
        // P3-5: Standing Rules — 检查是否有任务级预先批准覆盖拒绝决策
        const standingAllowed = await this.checkStandingRules(tool.name, input);
        if (!standingAllowed) {
          return {
            allowed: false,
            error: decision.reason || 'Permission denied',
          };
        }
      }

      if (decision.effect === 'ask') {
        // P0（2026-11-04）：`ask` **不是** `allow`。本执行器是 CLI / 优化器路径，
        // 没有审批通道 ⇒ 只能 fail-closed 并把原因交回模型。
        return {
          allowed: false,
          error:
            decision.reason ||
            'Permission requires user approval, which this executor cannot request',
        };
      }
    } catch (error) {
      // @ignore-catch — 权限检查抛异常属于正常控制流
      return {
        allowed: false,
        error:
          error instanceof Error ? error.message : 'Permission check error',
      };
    }

    return {
      allowed: true,
      error: null,
    };
  }

  /**
   * P3-5: 检查 Standing Rules — 任务级预先批准的工具调用
   */
  private async checkStandingRules(
    toolName: string,
    input: Record<string, unknown>
  ): Promise<boolean> {
    try {
      const { getStandingRuleEngine } =
        await import('@openliri/infra/permission/StandingRuleEngine');
      const engine = getStandingRuleEngine();
      // 尝试从 input 中提取 target（常见键：file_path, path, url, email, target）
      const target =
        (input.file_path as string) ||
        (input.path as string) ||
        (input.url as string) ||
        (input.email as string) ||
        (input.target as string);
      const result = engine.checkPermission(toolName, target || undefined);
      return result.matched;
    } catch (err) {
      handleError(err, {
        module: 'tools:executor',
        action: 'checkStandingRule',
      });
      return false;
    }
  }

  /**
   * 处理结果
   * @param tool 工具实例
   * @param result 工具执行结果
   * @param toolUseID 工具使用ID
   * @returns 工具结果块
   */
  processResult(
    tool: Tool,
    result: ToolResult,
    toolUseID: string
  ): ToolResultBlock {
    // 读取面修正（2026-09-29）：本处原**只读 `data`** ⇒ 只填 `result` 的工具其块
    // `result`/`output` 恒为空；彼时补 `data` 优先 + `result` 回退。
    //
    // B2-c 读取侧收口（2026-09-30）：全仓 **51 处写入点**已全部迁移至 `data`
    // ⇒ `result` 回退恒不命中，予以删除（该回退曾是它们进入"模型可见块"的唯一通道）。
    const payload = result.data;
    return {
      toolCallId: toolUseID,
      toolName: tool.name,
      result: payload,
      // 错误通道修正（同批，另案 ④）：本处原**只读 `metadata.error`**，而全仓工具按项目约定
      // 把失败信息写**顶层 `error`**（如 `failProjectTool`、`TaskStopTool`）⇒ 模型侧
      // `error || '{}'` 恒取到 `{}`，失败原因从不进入模型视野。此处补顶层 `error` 回退。
      error:
        typeof result.metadata?.error === 'string'
          ? result.metadata.error
          : typeof result.error === 'string'
            ? result.error
            : null,
      output: typeof payload === 'string' ? payload : JSON.stringify(payload),
      executionTime: 0,
    };
  }

  /**
   * 中断执行
   */
  interrupt(): void {
    this.interrupted = true;
  }

  /**
   * 检查执行状态
   * @returns 是否正在执行
   */
  isRunning(): boolean {
    return this.concurrentExecutions.size > 0;
  }

  /**
   * 检查是否被中断
   * @returns 是否被中断
   */
  isInterrupted(): boolean {
    return this.interrupted;
  }

  /**
   * 获取权限管理器
   * @returns 权限管理器实例
   */
  getPermissionManager(): PermissionManager {
    return this.permissionManager;
  }

  /**
   * 设置权限管理器
   * @param permissionManager 权限管理器实例
   */
  setPermissionManager(permissionManager: PermissionManager): void {
    this.permissionManager = permissionManager;
  }

  /**
   * 获取治理管理器
   * @returns 治理管理器实例
   */
  getGovernanceManager(): GovernanceManager {
    return this.governanceManager;
  }

  /**
   * 设置治理管理器
   * @param governanceManager 治理管理器实例
   */
  setGovernanceManager(governanceManager: GovernanceManager): void {
    this.governanceManager = governanceManager;
  }

  /**
   * 启用治理闭环
   */
  enableGovernance(): void {
    this.useGovernance = true;
  }

  /**
   * 禁用治理闭环
   */
  disableGovernance(): void {
    this.useGovernance = false;
  }

  /**
   * 检查是否启用治理闭环
   * @returns 是否启用
   */
  isGovernanceEnabled(): boolean {
    return this.useGovernance;
  }

  /**
   * P2-2: 自动修复 LLM 工具参数类型偏差
   * 对标 hermes-agent coerce_tool_args() 的 7 种类型强制修复
   */
  private coerceInputIfNeeded(
    tool: Tool,
    input: Record<string, unknown>
  ): { input: Record<string, unknown>; modified: boolean } {
    try {
      const toolInfo = tool.getInfo();
      if (!toolInfo?.params) return { input, modified: false };

      const schema: ToolSchema = {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      };

      for (const param of toolInfo.params) {
        schema.properties![param.name] = {
          type: param.type || 'string',
          description: param.description,
          ...(param.enum ? { enum: param.enum } : {}),
        };
        if (param.required) schema.required!.push(param.name);
      }

      const result = tryCoerceToolArgs(input, schema);
      return { input: result.input, modified: result.modified };
    } catch (err) {
      handleError(err, {
        module: 'tools:executor',
        action: 'coerceToolArgs',
      });
      return { input, modified: false };
    }
  }

  /**
   * 执行安全检查
   * @param tool 工具实例
   * @param input 工具输入
   * @returns 安全检查结果
   */
  private performSecurityCheck(
    tool: Tool,
    input: Record<string, unknown>
  ): {
    safe: boolean;
    warnings: string[];
    errors: string[];
  } {
    const warnings: string[] = [];
    const errors: string[] = [];

    // 对于执行类工具（bash / powershell / code_run），执行额外的安全检查。
    // A-4（2026-10-18）：判定走**能力声明位** `sandboxLevel === 'execution'`，不再按工具名分支。
    if (
      tool.sandboxLevel === 'execution' &&
      typeof input.command === 'string' &&
      input.command
    ) {
      const command = input.command;
      const args = (input.args as string[]) || [];

      // 执行预执行安全检查
      const checkResult = preExecutionCheck(command, args);
      warnings.push(...checkResult.warnings);
      errors.push(...checkResult.errors);
    }

    // 检查路径参数
    for (const [key, value] of Object.entries(input)) {
      if (
        typeof value === 'string' &&
        (key.includes('path') || key.includes('file'))
      ) {
        if (isPathTraversal(value)) {
          errors.push(`Path traversal detected in ${key}: ${value}`);
        }
      }
    }

    return {
      safe: errors.length === 0,
      warnings,
      errors,
    };
  }

  /**
   * 记录工具执行
   * 除内部执行日志外，同时写入 AnalyticsService 与 query_logs——
   * 修复仪表盘"工具调用 Top 10"假数据：主执行路径（TAORLoop → ToolExecutionService → ToolExecutor）
   * 此前只写收敛检测，不写统计，导致分析面板永远读到 0/空。
   */
  private recordToolExecution(
    toolName: string,
    executionId: string,
    startTime: number,
    success: boolean,
    sessionId?: string
  ): void {
    const executionTime = Date.now() - startTime;
    if (success) {
      this.addExecutionLog(
        executionId,
        'info',
        `工具执行成功: ${toolName} (${executionTime}ms)`
      );
    } else {
      this.addExecutionLog(
        executionId,
        'error',
        `工具执行失败: ${toolName} (${executionTime}ms)`
      );
    }
    this.updateExecutionStats(toolName, executionTime, success);
    this.cleanupExpiredLogs();

    // 统计埋点（动态 import 避免循环依赖）——统一收口点，覆盖 QueryEngine/TAORLoop/Orchestrator 全部工具执行路径
    void this.reportToolExecutionToAnalytics(
      toolName,
      executionId,
      executionTime,
      success,
      sessionId
    );
  }

  /** 上报工具执行统计：AnalyticsService（内存，驱动 /v1/analytics/dashboard）+ query_logs（SQLite 持久化） */
  private async reportToolExecutionToAnalytics(
    toolName: string,
    executionId: string,
    durationMs: number,
    success: boolean,
    sessionId?: string
  ): Promise<void> {
    try {
      const { analyticsService } =
        await import('@openliri/infra/analytics/AnalyticsService');
      analyticsService.logEvent('tool_execute', {
        tool_name: toolName,
        success,
        duration_ms: durationMs,
        execution_id: executionId,
      });
    } catch (err) {
      // @ignore-catch — 统计上报失败不影响工具执行
    }
    if (!sessionId) return;
    try {
      const { getQueryLogStore } =
        await import('@modules/query/QueryLogStore.js');
      await getQueryLogStore()
        .log({
          sessionId,
          type: 'tool_call',
          toolName,
          promptTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          durationMs,
          success,
          error: success ? undefined : `execution_id:${executionId}`,
          timestamp: Date.now(),
        })
        .catch((err: unknown) => {
          // @ignore-catch — query_logs 落库失败不影响工具执行
        });
    } catch (err) {
      // @ignore-catch — QueryLogStore 不可用时跳过持久化
    }
  }

  /**
   * 获取执行统计
   */
  getExecutionStats(
    toolName?: string
  ): ToolExecutionStats | Map<string, ToolExecutionStats> {
    if (toolName) {
      return (
        this.executionStats.get(toolName) || {
          executionCount: 0,
          averageExecutionTime: 0,
          successRate: 0,
          totalExecutionTime: 0,
          successfulExecutions: 0,
          failedExecutions: 0,
        }
      );
    }
    return new Map(this.executionStats);
  }

  /**
   * 获取执行日志
   */
  getExecutionLogs(executionId: string): ToolExecutionLog[] {
    return this.executionLogs.get(executionId) || [];
  }

  /**
   * 获取当前并发执行数
   */
  getConcurrentExecutionCount(): number {
    return this.concurrentExecutions.size;
  }

  /**
   * 获取活跃执行ID列表
   */
  getActiveExecutionIds(): string[] {
    return Array.from(this.concurrentExecutions.keys());
  }

  /**
   * 取消执行
   */
  async cancelExecution(_executionId: string): Promise<boolean> {
    // 当前执行链未保留逐调用可中止句柄：不删除活跃追踪、不伪报已取消。
    return false;
  }

  /**
   * 重置执行器
   */
  reset(): void {
    this.concurrentExecutions.clear();
    this.executionStats.clear();
    this.executionLogs.clear();
  }

  /**
   * 更新执行统计
   */
  private updateExecutionStats(
    toolName: string,
    executionTime: number,
    success: boolean
  ): void {
    const defaultStats = {
      executionCount: 0,
      averageExecutionTime: 0,
      successRate: 0,
      totalExecutionTime: 0,
      successfulExecutions: 0,
      failedExecutions: 0,
    };
    const stats = this.executionStats.get(toolName) || { ...defaultStats };

    stats.executionCount!++;
    stats.totalExecutionTime! += executionTime;
    stats.averageExecutionTime =
      stats.totalExecutionTime! / stats.executionCount!;

    if (success) {
      stats.successfulExecutions!++;
    } else {
      stats.failedExecutions!++;
    }

    stats.successRate =
      (stats.successfulExecutions! / stats.executionCount!) * 100;

    this.executionStats.set(toolName, stats);
  }

  /**
   * 添加执行日志
   */
  private addExecutionLog(
    executionId: string,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    data?: unknown
  ): void {
    const logs = this.executionLogs.get(executionId) || [];
    logs.push({
      timestamp: new Date(),
      level,
      message,
      data,
    });
    this.executionLogs.set(executionId, logs);
  }

  /**
   * 清理过期的执行日志
   */
  private cleanupExpiredLogs(): void {
    const now = Date.now();
    const retentionTime = 24 * 60 * 60 * 1000;

    for (const [key, logs] of this.executionLogs.entries()) {
      if (logs.length > 0) {
        const lastLogTime = logs[logs.length - 1].timestamp.getTime();
        if (now - lastLogTime > retentionTime) {
          this.executionLogs.delete(key);
        }
      }
    }
  }
}

/**
 * 创建工具执行器实例
 * @param permissionManager 权限管理器实例
 * @param governanceManager 治理管理器实例
 * @param useGovernance 是否启用治理闭环
 * @param useHooks 是否启用Hook系统
 * @returns 工具执行器实例
 */
export function createToolExecutor(
  permissionManager?: PermissionManager,
  governanceManager?: GovernanceManager,
  useGovernance: boolean = true,
  useHooks: boolean = true
): ToolExecutor {
  return new ToolExecutor(
    permissionManager,
    governanceManager,
    useGovernance,
    useHooks
  );
}
