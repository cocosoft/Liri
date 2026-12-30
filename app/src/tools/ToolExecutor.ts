/**
 * 工具执行器
 * 负责工具的执行、权限检查、输入验证等功能
 */
import { Tool } from './types/Tool';
export { validateToolOutputShape } from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { ToolResult, createToolResult } from './types/ToolResult';
import { ToolUseContext } from './types/ToolUseContext';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import { resolvePolicy } from '@openliri/infra/permission';
import { GovernanceManager } from '@modules/governance/managers/GovernanceManager';
import { handleError } from '@openliri/infra/error';
import { tryCoerceToolArgs } from './ToolArgCoercer.js';
import type { ToolSchema } from './ToolArgCoercer.js';
import {
  findMissingRequiredParams,
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';
import {
  preExecutionCheck,
  isPathTraversal,
  sanitizePath,
} from '@openliri/infra/security';
import type {
  ToolExecutionStats,
  ToolExecutionLog,
} from '@openliri/infra/utils/toolContract/ToolTypes';
import {
  PATH_ARG_KEYS,
  collectPathArgValues,
} from '@openliri/infra/utils/toolContract/pathArgs';
import { ToolExecutorExecutionBase } from './utils/toolExecutorExecutionBase';

/** 路径语义键的宽松提示（`file_path` / `outputPath` / `files` / `metadata` 之外的显式命名） */
const PATH_KEY_HINT = /(path|file)/i;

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

export class ToolExecutor extends ToolExecutorExecutionBase {
  constructor(
    permissionManager?: PermissionManager,
    governanceManager?: GovernanceManager,
    useGovernance: boolean = true,
    useHooks: boolean = true
  ) {
    super(permissionManager, governanceManager, useGovernance, useHooks);
  }

  async validateInput(
    tool: Tool,
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{ valid: boolean; error: string | null }> {
    // issue #2120：优先调用带上下文的 validateInputWithContext
    const contextValidator = (
      tool as unknown as {
        validateInputWithContext?: (
          input: Record<string, unknown>,
          context?: ToolUseContext
        ) =>
          | { result: boolean; message?: string }
          | Promise<{ result: boolean; message?: string }>;
      }
    ).validateInputWithContext;
    if (typeof contextValidator === 'function' || tool.validateInput) {
      try {
        const validationResult = await (typeof contextValidator === 'function'
          ? contextValidator.call(tool, input, context)
          : tool.validateInput!(input));
        if (!validationResult.result) {
          return {
            valid: false,
            error:
              ('message' in validationResult && validationResult.message) ||
              'Input validation failed',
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
    // #2122：data 为 undefined/循环引用等时确保 output 始终为字符串且不抛异常
    let output: string;
    if (typeof payload === 'string') {
      output = payload;
    } else {
      try {
        output = JSON.stringify(payload) ?? '';
      } catch {
        output = String(payload ?? '');
      }
    }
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
      output,
      executionTime: 0,
    };
  }

  /**
   * 中断执行
   */
  interrupt(): void {
    this.interrupted = true;
    this.abortActiveExecutions();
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
  protected coerceInputIfNeeded(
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
  protected performSecurityCheck(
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

    // 检查路径参数（issue #2288：**递归**扫描 —— 批量 / 媒体工具把真正的落点放在
    // `operations[]` / `files[]` 内，只扫顶层会漏检）
    for (const { key, value } of collectPathArgValues(input, PATH_ARG_KEYS, {
      match: (key) => PATH_KEY_HINT.test(key) || PATH_ARG_KEYS.includes(key),
    })) {
      if (isPathTraversal(value)) {
        errors.push(`Path traversal detected in ${key}: ${value}`);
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
  protected recordToolExecution(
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
      const stats = this.executionStats.get(toolName);
      // issue #2136：返回副本，防止调用方修改内部统计
      return stats
        ? { ...stats }
        : {
            executionCount: 0,
            averageExecutionTime: 0,
            successRate: 0,
            totalExecutionTime: 0,
            successfulExecutions: 0,
            failedExecutions: 0,
          };
    }
    return new Map(
      Array.from(this.executionStats.entries()).map(([key, stats]) => [
        key,
        { ...stats },
      ])
    );
  }

  /**
   * 获取执行日志
   */
  getExecutionLogs(executionId: string): ToolExecutionLog[] {
    // issue #2136：返回深拷贝日志，外部修改不得污染执行日志
    return (this.executionLogs.get(executionId) || []).map((log) =>
      structuredClone(log)
    );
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
