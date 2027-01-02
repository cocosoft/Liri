/**
 * SubAgentEngine - 子代理查询循环引擎
 *
 * 对标 CC 源码 runAgent.ts 实现完整的子代理执行生命周期：
 * 1. 调用 LLM 获取响应
 * 2. 解析 tool_use 请求
 * 3. 执行工具并返回结果
 * 4. 重复直到任务完成
 * 5. 支持最大轮次限制和中断
 */

import { randomUUID } from 'crypto';
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
} from '@openliri/infra/utils/aiContract';
import { DEFAULT_SUBAGENT_MAX_TURNS } from '@openliri/infra/constants';
import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
// F17（2026-11-22）：子代理工具执行同样受统一超时约束
import { runWithToolDeadline } from '@openliri/tool-base/utils/toolDeadline';
// P0-1（2026-11-11）：子代理内层工具**逐次授权**（外层只授权了 `agent` 这个名字）
import {
  authorizeToolCall,
  getEffectivePermissionRoles,
  PermissionManager,
} from '@openliri/infra/permission';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { resolveEffectiveWorkMode } from '@openliri/infra/utils/contracts/workMode';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { estimateMessagesTokens } from '@modules/tokenBudget/tokenizer/TokenEstimator';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { selectAgentModelProvider } from './agentModelSelection';
// G-2/E（2026-10-11）：子代理用量计入每日预算（`recordDailyBudgetFromUsage` 是非 chat 管线的唯一计账助手）
// P0-2（批次2）：逐轮日预算闸门复用同一个预算单例（与 chat / TAOR 同源）
import {
  ReActLoop,
  getDailyBudget,
  recordDailyBudgetFromUsage,
} from '@modules/query';
// P2-1（2026-10-27）：子代理与主循环**同阈值**（单一事实源在 ReActLoop）
import {
  DEFAULT_MAX_CONSECUTIVE_INVALID_TURNS,
  DEFAULT_MAX_CONSECUTIVE_BLOCKED_TURNS,
} from '@modules/query';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';
// G-01（2026-10-19）：调用**前**走与 chat 同一预算收口（此前仅"事后记账" ⇒ 批次内可透支）
import { assertEntryBudget } from '@modules/query/dailyBudgetGate';
import type {
  ReasonResult,
  ActResult,
  ToolCallEntry,
  ToolResultEntry,
  ReActEvent,
  SteeringEntry,
  TerminationReason,
} from '@modules/query';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { withRetry } from '@openliri/infra/utils/withRetry';
import { globalEventBus } from '@openliri/kernel/events/EventBus.js';
import { AgentEventType } from '@openliri/agent';
import { toWireToolName } from '../toolNameCodec';
// 接线期③ ③-A（2026-09-24）：子代理 run 的分配落图 + 失败归因
import {
  attributeAgentRun,
  type AgentRunAttribution,
  type AgentRunStepFact,
} from './runAttribution.js';

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { getAgentRunLedger } from './AgentRunLedger';

const logger = getLogger('tools:AgentTool:SubAgentEngine');

/**
 * 安全发布 EventBus 事件：失败时记录区分事件类型的日志，不阻塞主流程
 */
function safePublish(event: string, payload: Record<string, unknown>): void {
  try {
    globalEventBus.publish(event as any, payload);
  } catch (err) {
    handleError(err, {
      module: 'tools:AgentTool:SubAgentEngine',
      action: 'safePublish',
    });
    logger.warn('EventBus publish failed', {
      event,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 子代理进度事件类型
 */
export interface SubAgentProgressEvent {
  /** 子代理 ID */
  agentId: string;
  /** 事件类型 */
  type:
    | 'thinking'
    | 'tool_use'
    | 'tool_result'
    | 'progress'
    | 'complete'
    | 'error';
  /** 事件消息 */
  message: string;
  /** 工具调用 ID（工具调用时） */
  toolUseId?: string;
  /** 工具名称（工具调用时） */
  toolName?: string;
  /** 当前轮次 */
  turn?: number;
  /** 总轮次限制 */
  maxTurns?: number;
  /** 工具调用是否成功（tool_result 事件） */
  ok?: boolean;
  /** 工具调用终态（与 TOOL_CALL_END 口径一致） */
  status?: 'completed' | 'failed';
}

/**
 * 子代理引擎配置
 */
export interface SubAgentEngineConfig {
  /** 默认最大轮次 */
  defaultMaxTurns: number;
  /** 默认模型 */
  defaultModel: string;
  /** 超时时间（毫秒） */
  timeoutMs: number;
  /**
   * B1-9（可注入性前置，2026-09-22）：**LLM 客户端覆盖** —— 仅测试/嵌入场景使用。
   *
   * 设置后 `execute()` **跳过** `resolveModelRoute` + `providerRegistry` 解析
   * （因此测试不再依赖"模型已注册供应商"这一运行时前提）。
   * ❌ 生产路径不得设置：模型解析必须保持"走 registry"的单一事实源。
   */
  llmClientOverride?: AIProvider;
}

/**
 * 子代理执行请求
 */
export interface SubAgentRequest {
  /** Agent ID（自动生成可为空） */
  agentId?: string;
  /** 系统提示词 */
  systemPrompt: string;
  /** 用户消息列表 */
  messages: ChatMessage[];
  /** 可用工具定义 */
  tools: ToolDefinition[];
  /** 实际工具实例映射（name -> Tool） */
  toolInstances: Map<string, Tool>;
  /** 最大轮次 */
  maxTurns?: number;
  /** 模型覆盖 */
  model?: string;
  /**
   * 接线期③ ③-A（2026-09-24）：本次执行**被指派的角色/类型**（如 `architect`）。
   *
   * 由调用方（`AgentTool`）填入其落盘用的同一值（`subagent_type || 归一类型`）；
   * 仅用于失败归因时建图（agent 节点），不影响执行本身。缺省 ⇒ 不建分配边。
   */
  assignedRole?: string;
  /**
   * 父级工具上下文透传（BUG 5 修复 2026-08-27）：子代理内部工具调用携带
   * 真实 sessionId/权限上下文——原恒传 { messages: [] }，依赖 context.sessionId
   * 的工具行为异常（send_message 的 sender 恒 'main'、权限拦截失准）
   */
  toolContext?: ToolUseContext;
  /**
   * 外部消息源（teammate 体系集成）：执行期间每轮 LLM 调用前拉取，
   * 将投递给该子 agent 的消息注入上下文（如 SendMessageTool 的消息）
   */
  messageSource?: () => ChatMessage[];
  /**
   * 外部取消信号（BUG 15 修复 2026-08-27）：调用方（如 ParallelOrchestrator 的 abortAll，
   * 该文件已随 B-4 删除）传入 AbortSignal，引擎在循环与工具调用间响应取消——
   * 原先调用方自建的 AbortController 无法传入 engine，abortAll() 形同虚设
   */
  signal?: AbortSignal;
}

/**
 * 子代理执行结果
 */
export interface SubAgentResult {
  /** Agent ID */
  agentId: string;
  /** 是否完成 */
  completed: boolean;
  /** 最终输出内容 */
  output: string;
  /** 工具调用总次数 */
  toolCallCount: number;
  /** 实际执行轮次 */
  turnsUsed: number;
  /** Token 使用情况 */
  tokenUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** 错误信息 */
  error?: string;
  /** L4（2026-09-06）：终止语义细分（completed/max_turns/aborted/error/budget_exhausted/loop_detected）——
   *  由 SubAgentLoop 骨架 getTerminationReason() 派生，不再折叠为单一 error 文本 */
  terminationReason?: TerminationReason;
  /**
   * O4：是否因**整体超时**终止（由超时定时器首次触发时置位）。
   *
   * 与 `terminationReason === 'aborted'` 并存而不互相替代：`aborted` 无法区分
   * "用户中止"与"超时"，故超时**单独成字段**，供上层做
   * `ok = 执行成功 ∧ 门禁通过 ∧ 未超时` 的**正向合取**（避免按错误文本做字符串匹配）。
   */
  timedOut?: boolean;
  /** 执行时长（毫秒） */
  durationMs: number;
  /**
   * 接线期③ ③-A（2026-09-24）：**未完成时**的根因候选（经系统图沿反向边回溯）。
   *
   * 仅在 `completed === false` 且能定位到步骤/执行者时给出；成功路径恒为 `undefined`。
   * 由上层（`AgentTool`）随运行台账落盘（`agent_runs.attribution_json`），供面板/审计复核。
   */
  attribution?: AgentRunAttribution;
}

/**
 * 子代理引擎
 *
 * 管理子代理的完整执行生命周期：
 * - 多轮 LLM 查询循环
 * - 工具调用与结果处理
 * - 进度事件通知
 * - 中断与超时控制
 */
/** 引擎本地 run 句柄（0a 收敛后仅承载"中止能力"；存续/归属判据已归台账） */
type EngineRunHandle = {
  abortController: AbortController;
  startTime: number;
};

export class SubAgentEngine {
  private config: SubAgentEngineConfig;
  /**
   * 引擎本地**句柄表**（0a 收敛后不再是事实源）。
   *
   * 修复前本表同时承载"存续"（`hasActiveAgentForSession`）与"归属"
   * （`ownerSessionId`）两类判据，与 `AgentRunLedger` 形成两套口径；且并行批次
   * worker 只登记在此、台账看不见 ⇒ 同一 run 在两处可见性不一致（M-0 母根因）。
   * 收敛后本表只保留**中止能力**所需的最小状态，判据一律问台账。
   */
  private activeAgents: Map<string, EngineRunHandle> = new Map();

  /**
   * @param config 引擎配置
   */
  constructor(config?: Partial<SubAgentEngineConfig>) {
    const normalizePositiveInt = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.max(1, Math.floor(value))
        : fallback;
    this.config = {
      // 调用方分级上限统一入口（loopTurnLimits，对标 cc_code 2026-09-01）
      defaultMaxTurns: config?.defaultMaxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
      defaultModel: config?.defaultModel ?? '',
      timeoutMs: config?.timeoutMs ?? 600000,
      llmClientOverride: config?.llmClientOverride,
    };
    // issue #2377：非法数值配置归一为默认值，避免 NaN/0 立即超时
    this.config.defaultMaxTurns = normalizePositiveInt(
      this.config.defaultMaxTurns,
      DEFAULT_SUBAGENT_MAX_TURNS
    );
    this.config.timeoutMs = normalizePositiveInt(this.config.timeoutMs, 600000);
  }

  /**
   * 执行子代理任务
   *
   * @param request 子代理执行请求
   * @param onProgress 进度回调
   * @returns 执行结果
   */
  async execute(
    request: SubAgentRequest,
    onProgress?: (event: SubAgentProgressEvent) => void
  ): Promise<SubAgentResult> {
    const agentId =
      request.agentId || `sa-${randomUUID().replace(/-/g, '').substring(0, 8)}`;
    const abortController = new AbortController();
    const startTime = Date.now();

    // B1-5（P0-5 / I3）：句柄**先捕获再登记** —— 结束路径据"引用相等"判断自己是否
    // 仍是当前登记（同 id 重跑时，旧 run 不得注销新 run 的条目/句柄）。
    const handle: EngineRunHandle = { abortController, startTime };
    this.activeAgents.set(agentId, handle);
    // 0a（2026-09-22 单一事实源收敛）：引擎入口**统一登记台账**（幂等）——
    // · 单代理路径：`AgentTool.beginRun` 已登记（含准入预留的 `weight`）⇒ 此处只补 sessionId；
    // · 并行批次 worker（id = `${batchId}::${taskKey}`）：此前**不经台账**（M-0 缺口）
    //   ⇒ 以 `weight: 0` 登记（额度已由批次预留覆盖，禁止重复计入 `liveCount()`）。
    getAgentRunLedger().ensureCoveredRun({
      id: agentId,
      name: agentId,
      type: 'general',
      startTime,
      sessionId: request.toolContext?.sessionId,
    });

    // BUG 15 修复（2026-08-27）：接入外部取消信号——调用方（如
    // ParallelOrchestrator 的 abortAll，该文件已随 B-4 删除）通过 request.signal 取消任务时，联动中止
    // 内部 abortController，使循环检测与工具调用中断路径生效
    const externalSignal = request.signal;
    const onExternalAbort = (): void => abortController.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }
    // issue #850：正常完成/异常出口都必须解绑，避免 Swarm 共享 signal 残留监听器
    const detachExternalAbort = (): void => {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    };

    // P2-13: 注册子代理到事件泵（500ms 轮询 + 2s 心跳）
    let eventPumpStarted = false;
    try {
      const { getSubAgentEventPump } =
        await import('@modules/subagent/SubAgentEventPump');
      const pump = getSubAgentEventPump();
      pump.register(agentId);
      // A 修复（2026-08-27）：start 幂等（内部先 stop 再启动），去掉私有字段字符串索引 hack
      pump.start();
      eventPumpStarted = true;
    } catch (err) {
      handleError(err, {
        module: 'tools:AgentTool:SubAgentEngine',
        action: 'startEventPump',
      });
    }

    // 整体超时保护：超时后自动 abort，防止子代理永久挂起
    // O4：超时**单独置位**（`terminationReason` 只会是 'aborted'，无法与用户中止区分）
    let timedOut = false;
    const timeoutMs = this.config.timeoutMs;
    const timeoutTimer = setTimeout(() => {
      if (!abortController.signal.aborted) {
        timedOut = true;
        logger.warn('SubAgent 执行超时，自动中止', { agentId, timeoutMs });
        abortController.abort();
      }
    }, timeoutMs);

    const maxTurns =
      typeof request.maxTurns === 'number' &&
      Number.isFinite(request.maxTurns) &&
      request.maxTurns > 0
        ? Math.max(1, Math.floor(request.maxTurns))
        : this.config.defaultMaxTurns;
    let toolCallCount = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    // 接线期③ ③-A：本次 run 的执行步骤事实（仅失败时用于归因，成功路径零用途）
    const stepFacts: AgentRunStepFact[] = [];

    const otel = getOTelTracing();
    const execSpan = otel.startSpanSafe('subAgent.execute', {
      'agent.id': agentId,
      'max.turns': maxTurns,
      'tools.count': request.tools.length,
    });

    // 发射 Agent 开始执行事件
    safePublish(AgentEventType.EXECUTE_START, {
      agentId,
      turn: 0,
      maxTurns,
      message: `子代理 ${agentId} 开始执行`,
    });

    try {
      // B1-9：测试/嵌入场景可注入 LLM 客户端（跳过模型解析，见 `llmClientOverride` 注释）
      const llmClient =
        this.config.llmClientOverride ??
        (await this.resolveAgentLlmClient(request.model));

      const messages: ChatMessage[] = [
        { role: 'system', content: request.systemPrompt },
        ...request.messages,
      ];

      // 1-④（2026-09-01）：复用 ReActLoop 核心循环（SubAgentLoop），替代独立 for 循环
      const loop = new SubAgentLoop({
        engine: this,
        llmClient,
        messages,
        tools: request.tools,
        model: request.model,
        maxTurns,
        abortSignal: abortController.signal,
        toolInstances: request.toolInstances,
        toolContext: request.toolContext,
        onThinkingDelta: (content, turn) => {
          safePublish(AgentEventType.THINKING_DELTA, {
            agentId,
            content,
            turn,
          });
        },
        onToolStart: async (name, id, turn, count) => {
          safePublish(AgentEventType.TOOL_CALL_START, {
            agentId,
            toolName: name,
            toolUseId: id,
            turn,
          });
          // P2-13: 心跳刷新 — 每次工具调用后更新心跳
          if (eventPumpStarted) {
            try {
              const { getSubAgentEventPump } =
                await import('@modules/subagent/SubAgentEventPump');
              getSubAgentEventPump().heartbeat(agentId, count);
            } catch (err) {
              handleError(err, {
                module: 'tools:AgentTool:SubAgentEngine',
                action: 'heartbeat',
              });
            }
          }
          onProgress?.({
            agentId,
            type: 'tool_use',
            message: `调用工具: ${name}`,
            toolUseId: id,
            toolName: name,
            turn: turn + 1,
            maxTurns,
          });
        },
        onToolResult: (name, id, content, turn, ok) => {
          // 接线期③ ③-A：记录步骤事实（含成功/失败），供未完成时归因
          stepFacts.push({ stepId: id, tool: name, ok });
          safePublish(AgentEventType.TOOL_CALL_DELTA, {
            agentId,
            toolName: name,
            toolUseId: id,
            content,
            turn,
          });
          safePublish(AgentEventType.TOOL_CALL_END, {
            agentId,
            toolName: name,
            toolUseId: id,
            // 2026-09-25 修复：`status` 原**硬编码 `'completed'`** ⇒ 工具缺失 / 执行异常
            //（`ok=false`，见 `:1055` 的 D3 注释"不再被上报为全成功"）在编排事件流与历史
            // JSONL 里被记成"已完成"。同一回调内已两次按真实结果取值（`:405` 的
            // `stepFacts:{ok}`、`:1081` 的 `results.status = ok ? 'success' : 'error'`）
            // ⇒ 此处按真实结果给出 `completed` / `failed`
            //（`completed | failed` 为全仓 tool_call 状态的既有词汇，见 project_rules §1.6）。
            status: ok ? 'completed' : 'failed',
            turn,
          });
          onProgress?.({
            agentId,
            type: 'tool_result',
            message: ok ? `工具 ${name} 执行完成` : `工具 ${name} 执行失败`,
            toolUseId: id,
            toolName: name,
            turn: turn + 1,
            maxTurns,
            ok,
            status: ok ? 'completed' : 'failed',
          });
        },
        onProgressThinking: (turnNum, maxTurnsLimit) => {
          safePublish(AgentEventType.THINKING_START, {
            agentId,
            turn: turnNum - 1,
            message: `子代理第 ${turnNum}/${maxTurnsLimit} 轮思考`,
          });
          safePublish(AgentEventType.THINKING_END, {
            agentId,
            turn: turnNum - 1,
          });
          onProgress?.({
            agentId,
            type: 'thinking',
            message: `子代理执行第 ${turnNum}/${maxTurnsLimit} 轮`,
            turn: turnNum,
            maxTurns: maxTurnsLimit,
          });
        },
        onUsage: (usage) => {
          if (usage) {
            totalPromptTokens += usage.prompt_tokens || 0;
            totalCompletionTokens += usage.completion_tokens || 0;
          }
        },
      });
      const loopResult = await loop.runCollect({
        messageSource: request.messageSource,
      });
      // 同步循环内工具计数到外壳（catch 异常路径的 EXECUTE_ERROR 展示用）
      toolCallCount = loopResult.toolCallCount;

      this.endRun(
        agentId,
        loopResult.completed ? 'completed' : 'failed',
        handle
      );
      clearTimeout(timeoutTimer);
      const durationMs = Date.now() - startTime;

      if (loopResult.completed) {
        onProgress?.({
          agentId,
          type: 'complete',
          message: '子代理任务完成',
        });
        safePublish(AgentEventType.EXECUTE_END, {
          agentId,
          completed: true,
          toolCallCount: loopResult.toolCallCount,
          turnsUsed: loopResult.turnsUsed,
          durationMs,
          // L4：终止语义透传（正常完成 = 'completed'）
          terminationReason: loopResult.terminationReason,
        });
        otel.endSpanSafe(execSpan, SpanStatusCode.OK);
        // P2-13: 子代理完成 — 通知事件泵
        if (eventPumpStarted) {
          try {
            const { getSubAgentEventPump } =
              await import('@modules/subagent/SubAgentEventPump');
            getSubAgentEventPump().complete(agentId);
            getSubAgentEventPump().unregister(agentId);
          } catch (err) {
            handleError(err, {
              module: 'tools:AgentTool:SubAgentEngine',
              action: 'eventPumpComplete',
            });
          }
        }
        detachExternalAbort();
        return {
          agentId,
          completed: true,
          output: loopResult.output,
          toolCallCount: loopResult.toolCallCount,
          turnsUsed: loopResult.turnsUsed,
          tokenUsage: {
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            totalTokens: totalPromptTokens + totalCompletionTokens,
          },
          durationMs,
          terminationReason: loopResult.terminationReason,
          timedOut,
        };
      }

      // 未完成（abort / max turns）——清理事件泵 + 收尾事件
      if (eventPumpStarted) {
        try {
          const { getSubAgentEventPump } =
            await import('@modules/subagent/SubAgentEventPump');
          getSubAgentEventPump().fail(agentId);
          getSubAgentEventPump().unregister(agentId);
        } catch (err) {
          handleError(err, {
            module: 'tools:AgentTool:SubAgentEngine',
            action: 'eventPumpMaxTurns',
          });
        }
      }
      safePublish(AgentEventType.EXECUTE_END, {
        agentId,
        completed: false,
        toolCallCount: loopResult.toolCallCount,
        turnsUsed: loopResult.turnsUsed,
        durationMs,
        // L4：截断/中止/错误细分透传（不再折叠为单一 error 文本）
        terminationReason: loopResult.terminationReason,
        error: loopResult.error || '子代理执行未完成',
      });
      otel.endSpanSafe(execSpan, SpanStatusCode.ERROR, 'incomplete');
      // 接线期③ ③-A：未完成 ⇒ 沿系统图回溯一次（成功路径不调用）
      const incompleteResult = this.buildResult(agentId, startTime, {
        completed: false,
        output: loopResult.output || '子代理执行未完成',
        toolCallCount: loopResult.toolCallCount,
        turnsUsed: loopResult.turnsUsed,
        tokenUsage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens,
        },
        // #2935：引擎超时明确标注 timeoutSource=agent_engine，区分上层工具包装器超时
        error: timedOut
          ? `子代理执行超时（引擎预算 ${timeoutMs}ms，timeoutSource=agent_engine）`
          : loopResult.error || '子代理执行未完成',
        terminationReason: loopResult.terminationReason,
        timedOut,
      });
      const attribution = this.traceIncompleteRun(
        agentId,
        request.assignedRole,
        stepFacts
      );
      detachExternalAbort();
      return attribution
        ? { ...incompleteResult, attribution }
        : incompleteResult;
    } catch (error) {
      clearTimeout(timeoutTimer);
      this.endRun(agentId, 'failed', handle);

      // P2-13: 子代理失败 — 通知事件泵
      if (eventPumpStarted) {
        try {
          const { getSubAgentEventPump } =
            await import('@modules/subagent/SubAgentEventPump');
          getSubAgentEventPump().fail(agentId);
          getSubAgentEventPump().unregister(agentId);
        } catch (err) {
          handleError(err, {
            module: 'tools:AgentTool:SubAgentEngine',
            action: 'eventPumpFail',
          });
        }
      }

      const errorMessage =
        error instanceof Error ? error.message : String(error);

      handleError(error, {
        module: 'tools:AgentTool:SubAgentEngine',
        action: 'execute',
      });

      otel.recordError(
        execSpan,
        error instanceof Error ? error : new Error(errorMessage)
      );
      otel.endSpanSafe(execSpan, SpanStatusCode.ERROR, errorMessage);

      // 发射执行错误事件
      safePublish(AgentEventType.EXECUTE_ERROR, {
        agentId,
        error: errorMessage,
        toolCallCount,
      });

      onProgress?.({
        agentId,
        type: 'error',
        message: errorMessage,
      });

      const failedResult = this.buildResult(agentId, startTime, {
        completed: false,
        output: '',
        toolCallCount,
        turnsUsed: 0,
        tokenUsage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens,
        },
        error: errorMessage,
        // O4：超时导致的异常路径同样要标记（否则上层无法做"未超时"的合取判定）
        timedOut,
      });
      // 接线期③ ③-A：异常路径同样回溯（步骤事实为异常前已记录的部分）
      const attribution = this.traceIncompleteRun(
        agentId,
        request.assignedRole,
        stepFacts
      );
      detachExternalAbort();
      return attribution ? { ...failedResult, attribution } : failedResult;
    }
  }

  /**
   * 接线期③ ③-A：**未完成时**做一次上游回溯（成功路径不调用 ⇒ 零开销）。
   *
   * 归因起点：最近一次**失败的工具调用**（若有）⇒ 否则本 run 节点（不猜失败步骤）。
   * 图结构与证据引用见 `./runAttribution`。
   */
  private traceIncompleteRun(
    runId: string,
    assignedRole: string | undefined,
    steps: readonly AgentRunStepFact[]
  ): AgentRunAttribution | undefined {
    const failedStep = [...steps].reverse().find((step) => !step.ok);
    return attributeAgentRun({
      runId,
      ...(assignedRole ? { agentId: assignedRole } : {}),
      steps,
      ...(failedStep ? { failedStepId: failedStep.stepId } : {}),
    });
  }

  /**
   * issue #707：登记一个可被 `abort(agentId)` 中止的非引擎循环 run（如 AgentTool 直调路径）。
   * 句柄以引用相等方式释放，避免误删同 id 新 run。
   */
  registerAbortableRun(agentId: string): {
    signal: AbortSignal;
    release: () => void;
  } {
    const abortController = new AbortController();
    const handle: EngineRunHandle = { abortController, startTime: Date.now() };
    this.activeAgents.set(agentId, handle);
    return {
      signal: abortController.signal,
      release: () => {
        if (this.activeAgents.get(agentId) === handle) {
          this.activeAgents.delete(agentId);
        }
      },
    };
  }

  /**
   * 中断子代理执行
   *
   * @param agentId 子代理 ID
   * @returns 是否成功中断
   */
  abort(agentId: string): boolean {
    const agent = this.activeAgents.get(agentId);
    if (!agent) return false;

    // M-1（P0-4，2026-09-22）：**先受理取消，不落终态** ——
    // `requestCancel()` 落非终态 `cancel_requested`，该状态**仍占并发槽位**
    // （`AgentRunLedger.isLive` 刻意包含它）。终态由被中止 run 自身的收敛路径落定
    // （`execute()` 出口的 `endRun`，`cancel_requested → failed` 合法）。
    //
    // 修复前此处直接 `endRun(agentId,'failed')`：取消**受理即落终态** ⇒ 槽位提前释放
    // ⇒ `liveCount()` 失真（Liri P0-4 指出的后果：取消中的 run 不再占额）。
    const accepted = getAgentRunLedger().requestCancel(agentId);
    if (!accepted) {
      // 台账无该条目或已是终态：仍要中止控制器（句柄是执行侧事实），但不改台账状态
      logger.warn('abort：台账未受理取消（条目缺失或已终态）', { agentId });
    }
    agent.abortController.abort();
    return true;
  }

  /**
   * 获取所有活跃子代理
   */
  getActiveAgents(): Array<{ agentId: string; elapsedMs: number }> {
    const now = Date.now();
    return Array.from(this.activeAgents.entries()).map(([agentId, agent]) => ({
      agentId,
      elapsedMs: now - agent.startTime,
    }));
  }

  /**
   * 该会话是否仍有活跃子代理 run（B1/O1-2：yield 恢复的唯一"仍应等待"判据）。
   *
   * 0a（2026-09-22 单一事实源收敛）：**改为委托台账** `hasLiveRunsForSession()` ——
   * 修复前按引擎自持 Map 作答，而 worker 只在该 Map、台账看不见 ⇒ 两套口径；
   * 收敛后 worker 也进台账（`ensureCoveredRun`，weight 0），单一谓词给出一致答案。
   */
  hasActiveAgentForSession(sessionId: string): boolean {
    return getAgentRunLedger().hasLiveRunsForSession(sessionId);
  }

  /**
   * 该 run 的**归属会话**（O14-2：控制面所有权原语，仅供授权校验使用）。
   *
   * 0a：**委托台账**（`execute` 入口经 `ensureCoveredRun` 登记 `sessionId`）——
   * 修复前 worker 的归属只有引擎能答、台账恒 miss，控制面须两处都问才不失配。
   */
  ownerSessionId(agentId: string): string | undefined {
    return getAgentRunLedger().ownerSessionId(agentId);
  }

  /**
   * 0a/0b：run 结束的**唯一出口** —— 收敛台账终态 + 释放本地句柄。
   *
   * 修复前只删自持 Map（`this.activeAgents.delete`），台账条目**永不收敛**；
   * 一旦 worker 进入台账，`hasLiveRunsForSession()` 会永久为真 ⇒ 父会话永不恢复。
   * `settle()` 终态幂等（`canTransition` 拒绝改写）⇒ 重复调用安全。
   *
   * B1-5（P0-5 / I3 **引用相等校验**）：`handle` 存在时，只有它**仍是当前登记**
   * 才允许收敛 —— 同 id 重跑场景下，旧 run 的结束**不得**把新 run 的句柄删掉
   * （修复前的盲删会让新 run 失去中止能力，并把台账条目误收敛）。
   */
  private endRun(
    agentId: string,
    status: 'completed' | 'failed',
    handle?: EngineRunHandle
  ): void {
    if (handle && this.activeAgents.get(agentId) !== handle) return;
    getAgentRunLedger().settle(agentId, status);
    this.activeAgents.delete(agentId);
  }

  /**
   * 解析子代理使用的 LLM 客户端（`route=agent` → 供应商实例）。
   *
   * B1-9：从 `execute()` 内联块**原样抽出**（行为中性），使其可被
   * `config.llmClientOverride` 短路 —— 测试不再依赖"模型已注册供应商"。
   *
   * N-38（2026-09-20）可诊断性修复（原文案保留）：`agent` 属 **chat 类 route**
   * ⇒ `resolveModelRoute` 会**优先走 SmartRouter 档位解析**
   *（`smartRouter.resolve(route)` → Judge/默认 tier → tierResolver），
   * 只有 SmartRouter 关闭时才回退「任务分工」。实测：配置里 `agent` 一直指向
   * llama.cpp（供应商未注册），而真正的失败原因是**档位默认模型**为未注册的
   * `246676332` —— 原文案把排查方向带偏（详见台账 N-38 / N-40）。
   * 故报错**带上实际解析到的模型名**，让"档位 vs 任务分工"两条链可被区分。
   */
  private async resolveAgentLlmClient(
    modelOverride?: string
  ): Promise<AIProvider> {
    const agentModel = await getAiRuntimePort().resolveModelRoute(
      RouteKey.AGENT
    );
    // issue #1000 / #2975：与 AgentTool 直调路径共用同一 Provider 选择守卫。
    const providerRegistry = getAiRuntimePort().providerRegistry;
    const selection = selectAgentModelProvider({
      registry: providerRegistry,
      modelOverride,
      routeModel: agentModel,
    });
    if (selection.failure) {
      throw new AppError(
        selection.failure.message,
        ErrorCategory.CONFIGURATION,
        ErrorSeverity.MEDIUM,
        selection.failure.code
      );
    }
    const llmClient = selection.provider;
    if (!llmClient) {
      throw new AppError(
        `SubAgentEngine: 子代理模型未解析到可用供应商（route=agent → 模型 "${modelOverride ?? agentModel ?? '(空)'}"）。` +
          `注意该 route 优先走 SmartRouter 档位解析，SmartRouter 关闭时才回退「模型管理→任务分工」` +
          `—— 请对照上述模型名检查对应来源（档位配置 / 任务分工）的模型是否已注册供应商。`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    return llmClient;
  }

  /**
   * 调用 LLM（使用 withRetry 标准重试）
   */
  private async callLLM(
    client: AIProvider,
    messages: ChatMessage[],
    tools: ToolDefinition[],
    model?: string,
    sessionId?: string,
    signal?: AbortSignal
  ): Promise<ChatResponse> {
    const resolvedModel =
      model ||
      this.config.defaultModel ||
      (await getAiRuntimePort().resolveModelRoute(RouteKey.AGENT));

    // G-01（2026-10-19）：**每次模型调用前**复核预算（单一收口，纯读）。
    // 原实现只在调用后 `recordDailyBudgetFromUsage` ⇒ 同一批次内可持续透支。
    assertEntryBudget({
      entry: sessionId ?? 'subagent',
      estimatedTokens: estimateMessagesTokens(messages),
    });

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('subAgent.callLLM', {
      model: resolvedModel,
      'messages.count': messages.length,
      'tools.count': tools.length,
    });

    try {
      const startTime = Date.now();
      const result = await withRetry(
        () =>
          client.chat(messages, {
            tools: tools.length > 0 ? tools : undefined,
            model: resolvedModel,
            // issue #970：取消/超时必须中断在途 LLM 请求（与直调路径 #707 同源）
            ...(signal ? { signal } : {}),
          }),
        { maxRetries: 2 }
      );
      const latencyMs = Date.now() - startTime;

      // 记录 token 使用到全局追踪系统
      getAiRuntimePort().trackUsage(
        result as unknown as Record<string, unknown>,
        {
          model: resolvedModel,
          latencyMs,
        }
      );

      // G-2/E（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 E）：子代理走**非 chat 管线**
      // （直调 provider，不经 `CoreAPI.chatStream` / `sendMessageFlow`）⇒ 此前其用量**不入每日预算**
      // （只入成本追踪）⇒ 子代理扇出可绕过日限额。此处按"provider 回显 usage"单点计入（与默认 LRO
      // 执行器同款：`recordDailyBudgetFromUsage` 是唯一的非 chat 计账助手）。
      recordDailyBudgetFromUsage(
        (result as { usage?: unknown }).usage,
        // G-01：会话归因（原为 undefined ⇒ 无法消费该会话的 waive-once 通行证）
        sessionId,
        // 债四「换算接线」（2026-10-13）：与 `trackUsage` **同一模型**（数出同源）⇒ 金额台账可取价
        resolvedModel
      );

      otel.endSpanSafe(span, SpanStatusCode.OK);
      return result;
    } catch (e) {
      otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
      otel.endSpanSafe(span, SpanStatusCode.ERROR, String(e));
      handleError(e, {
        module: 'tools:AgentTool:SubAgentEngine',
        action: 'callLLM',
      });
      throw e;
    }
  }

  /**
   * 执行单个工具调用
   */
  private async executeToolCall(
    toolCall: { id: string; name: string; arguments: Record<string, unknown> },
    toolInstances: Map<string, Tool>,
    toolContext?: ToolUseContext
  ): Promise<{ ok: boolean; content: string; failureKind?: ToolFailureKind }> {
    // issue #1229：模型回传的是 wire 安全名（如 calendar_add），而 toolInstances
    // 以真名（calendar:add）为键；未精确命中时按 wire 名反查真实工具实例。
    let tool = toolInstances.get(toolCall.name);
    if (!tool) {
      for (const candidate of toolInstances.values()) {
        if (toWireToolName(candidate.name) === toolCall.name) {
          tool = candidate;
          break;
        }
      }
    }
    if (!tool) {
      // #2976：错误里带上当前子代理可用工具（wire 名），让模型下一轮能自纠，
      // 也把“工具被角色定义裁剪”与“注册表缺失”两种情况从现象上区分开。
      const available = [
        ...new Set(
          Array.from(toolInstances.values()).map((candidate) =>
            toWireToolName(candidate.name)
          )
        ),
      ].sort();
      const availableHint =
        available.length > 0
          ? ` Available tools: ${available.slice(0, 30).join(', ')}${
              available.length > 30 ? ', …' : ''
            }`
          : ' No tools are available to this subagent.';
      return {
        ok: false,
        content: JSON.stringify({
          success: false,
          error:
            `Tool '${toolCall.name}' not found for this subagent.` +
            availableHint,
        }),
        failureKind: 'not_found',
      };
    }

    try {
      const parsedArgs =
        typeof toolCall.arguments === 'string'
          ? JSON.parse(toolCall.arguments)
          : (toolCall.arguments as Record<string, unknown>);
      // BUG 5 修复（2026-08-27）：透传真实工具上下文（原伪造 { messages: [] }）
      // N5 补充（2026-08-27）：调用方未传 toolContext（如 ParallelOrchestrator，该文件已随 B-4 删除）时
      // 显式告警暴露，避免静默伪造导致依赖 sessionId 的工具行为失真
      const resolvedContext = toolContext ?? ({} as unknown as ToolUseContext);
      if (!toolContext) {
        logger.warn(
          'executeToolCall 缺少工具上下文（toolContext），使用空上下文',
          {
            toolName: toolCall.name,
          }
        );
      }
      const result = await (async () => {
        // P0-1（2026-11-11）：逐次授权（deny / ask 一律不执行；子代理无就地审批 UI）
        const workMode = resolveEffectiveWorkMode(resolvedContext);
        const auth = await authorizeToolCall(PermissionManager.getInstance(), {
          // F17（2026-11-22）：按**真名**授权并带上工具对象（此前用模型传入名，
          // 别名不命中按真名配置的规则，风险退回名字启发式）。
          toolName: tool.name,
          args: parsedArgs,
          context: {
            ...(resolvedContext.sessionId
              ? { sessionId: resolvedContext.sessionId }
              : {}),
            ...(workMode ? { workMode } : {}),
            tool,
            userId: getRequestPrincipal().userId,
            userRoles: getEffectivePermissionRoles(),
          },
        });
        if (!auth.allowed) {
          logger.warn('子代理工具调用被权限层拒绝', {
            toolName: toolCall.name,
            kind: auth.kind,
            reason: auth.reason,
          });
          return {
            success: false,
            failureKind: 'permission_denied' as const,
            error:
              auth.kind === 'ask'
                ? `Tool '${toolCall.name}' requires approval: ${auth.reason ?? 'awaiting approval'}`
                : `Tool '${toolCall.name}' denied: ${auth.reason ?? 'not allowed'}`,
            metadata: {
              reason:
                auth.kind === 'ask' ? 'permission_ask' : 'permission_denied',
              errorCode:
                auth.kind === 'ask'
                  ? TOOL_ERROR_CODES.APPROVAL_REQUIRED
                  : TOOL_ERROR_CODES.PERMISSION_DENIED,
              ...(auth.denyInfo ? { permissionDeny: auth.denyInfo } : {}),
            },
          };
        }
        // F17（2026-11-22）：统一超时 + 取消（此前子代理直调无超时）
        return await runWithToolDeadline(
          (controller) =>
            tool.execute(parsedArgs, {
              ...resolvedContext,
              // #2976：内层工具必须看到自己的调用 ID，而不是继承父级 agent 调用的 toolUseId
              toolUseId: toolCall.id,
              abortController: controller,
            }),
          {
            parentSignal: resolvedContext.abortController?.signal,
            onTimeout: (timeoutMs) =>
              logger.warn('子代理工具执行超时，已取消底层执行', {
                toolName: tool.name,
                timeoutMs,
              }),
          }
        );
      })();
      // B2-c 读取侧收口（2026-09-30）：载荷以 **`data`** 为准，`result` 并行载荷已清零。
      const output = result.output || result.data || JSON.stringify(result);

      // P2-1（2026-10-27）：`ok` 必须反映**工具自身的成功位**——原实现只要没抛异常就记
      // `ok:true` ⇒ 子代理的"全失败"轮永远不存在 ⇒ 轮级熔断（即便打开）也不会触发。
      // `failureKind` 由工具侧结构化写入（CS02：不解析 error 文本）。
      const ok = result.success !== false;
      const failureKind: ToolFailureKind | undefined = ok
        ? undefined
        : (result.failureKind ?? 'tool_error');

      if (typeof output === 'string')
        return { ok, content: output, failureKind };

      return { ok, content: JSON.stringify(output), failureKind };
    } catch (error) {
      handleError(error, {
        module: 'tools:AgentTool:SubAgentEngine',
        action: 'executeToolCall',
      });
      return {
        ok: false,
        content: JSON.stringify({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        }),
        failureKind: 'tool_error',
      };
    }
  }

  /**
   * 构建执行结果
   */
  private buildResult(
    agentId: string,
    startTime: number,
    partial: {
      completed: boolean;
      output: string;
      toolCallCount: number;
      turnsUsed: number;
      tokenUsage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
      };
      error?: string;
      terminationReason?: TerminationReason;
      /** O4：是否整体超时终止 */
      timedOut?: boolean;
    }
  ): SubAgentResult {
    return {
      agentId,
      ...partial,
      durationMs: Date.now() - startTime,
    };
  }
}

/** SubAgentLoop 输入：外部消息源（teammate 投递，每轮 reason 前拉取） */
interface SubAgentLoopInput {
  messageSource?: () => ChatMessage[];
}

/** SubAgentLoop 结果（循环层；agentId/durationMs/tokenUsage 由 SubAgentEngine 外壳补全） */
interface SubAgentLoopResult {
  completed: boolean;
  output: string;
  toolCallCount: number;
  turnsUsed: number;
  error?: string;
  /** L4（2026-09-06）：终止语义细分（骨架 getTerminationReason 派生） */
  terminationReason?: TerminationReason;
}

/**
 * 子代理循环（1-④ 2026-09-01：复用 ReActLoop 核心循环，对标 deepseek 子代理复用 ReactLoopAgent）
 *
 * reason = LLM 调用 + 思考事件 + 外部消息注入 + assistant 消息回填；
 * act = 工具执行 + tool 结果回填。
 * SubAgentEngine 作为执行器外壳（abort/事件泵/otel/超时/进度/usage），循环体由本类承载，
 * 消灭第三套独立 for 循环实现（对齐决策 6：复用核心循环）。
 */
/**
 * P2-3（批次8，2026-12-04）：子代理终止原因的**穷尽**文案。
 *
 * 修复前 `finalize()` 的 switch 只覆盖 6 类，`no_progress` / `exploration_fatigue` /
 * `loop_detected` / `timeout` / `system_aborted` / `output_budget_exhausted` 等终态返回
 * `undefined` ⇒ 父层只看到"未完成"却没有归因。
 *
 * 只对既有语义需要专门措辞的少数原因分支；其余统一由 `reason` 派生（下划线转空格）——
 * 新增 `TerminationReason` 枚举值也**不会**静默无文案。这样也避免在子代理模块新增
 * 状态词汇裸字面量（state-literal 棘轮）。
 */
export function describeSubAgentTermination(
  reason: TerminationReason,
  maxIterations: number,
  lastError?: string
): string | undefined {
  switch (reason) {
    case 'completed':
      return undefined;
    case 'max_turns':
      return `Max turns (${maxIterations}) reached without completion`;
    case 'aborted':
      return 'Execution aborted';
    case 'budget_exhausted':
      return 'Token budget exhausted without completion';
    // 2026-12-11：三个**收敛**原因码自带文案。
    // 骨架收敛已不再写 `lastError`（正文由 app 侧单一来源生成）⇒ 走兜底的
    // `reason.replace(/_/g,' ')` 会把 `explore_budget_exhausted` 原样透给父代理，
    // 变成"未完成 + 一串英文下划线码"。
    case 'exploration_fatigue':
      return 'Converged: repeated exploration without progress';
    case 'explore_budget_exhausted':
      return 'Converged: exploration budget exhausted';
    case 'read_reexplore':
      return 'Converged: the same resource was read repeatedly';
    case 'error':
    case 'reasoning_error':
    case 'no_progress':
    case 'circuit_breaker':
    case 'environment_blocked':
    case 'internal_error':
    case 'loop_detected':
    case 'timeout':
    case 'compaction_failed':
    case 'awaiting_approval':
    case 'output_budget_exhausted':
    case 'todo_unfinished':
    case 'verifier_escalate':
    case 'diminishing_returns':
    case 'no_tool_call':
    case 'io_loop':
    case 'system_aborted':
    case 'yielded':
      return lastError ?? reason.replace(/_/g, ' ');
    default: {
      // 穷尽守卫：`TerminationReason` 新增成员而漏加 case 时**编译失败**
      //（此前是 if 链 + 兜底，注释声称有 `never` 保护但实际没有）。
      const _exhaustive: never = reason;
      return lastError ?? String(_exhaustive);
    }
  }
}

class SubAgentLoop extends ReActLoop<
  SubAgentLoopInput,
  unknown,
  SubAgentLoopResult
> {
  private toolCallCount = 0;

  constructor(
    private opts: {
      engine: SubAgentEngine;
      llmClient: AIProvider;
      messages: ChatMessage[];
      tools: ToolDefinition[];
      model?: string;
      maxTurns: number;
      abortSignal?: AbortSignal;
      toolInstances: Map<string, Tool>;
      toolContext?: ToolUseContext;
      onThinkingDelta?: (content: string, turn: number) => void;
      onToolStart?: (
        name: string,
        id: string,
        turn: number,
        toolCallCount: number
      ) => void;
      onToolResult?: (
        name: string,
        id: string,
        content: string,
        turn: number,
        ok: boolean
      ) => void;
      onProgressThinking?: (turn: number, maxTurns: number) => void;
      onProgressTool?: (name: string, turn: number, maxTurns: number) => void;
      onUsage?: (usage: ChatResponse['usage']) => void;
    }
  ) {
    super({
      maxIterations: opts.maxTurns,
      // P2-1（2026-10-27）：原为 0（= 关闭）⇒ 子代理路径**轮级熔断完全失效**
      //（连续无效轮 / 环境阻塞都不会中止，只能等 maxTurns 耗尽）。
      // 现与主循环同阈值、同分型（`classifyTurn()` 读 `failureKind`）。
      maxConsecutiveInvalidTurns: DEFAULT_MAX_CONSECUTIVE_INVALID_TURNS,
      maxConsecutiveBlockedTurns: DEFAULT_MAX_CONSECUTIVE_BLOCKED_TURNS,
      abortSignal: opts.abortSignal,
    });
  }

  /**
   * P0-1（批次1，2026-12-04）：把骨架产生的 steering 注入子代理上下文。
   *
   * 修复前：`ReActLoop` 在「外部抓取卡住 / 探索预算到顶 / 探索疲劳」时会 `queueSteering()`，
   * 但本子类未覆写 `onSteering`（默认 no-op）⇒ 条目被移出队列后**静默丢弃**，
   * 模型永远收不到纠偏指令，只能等熔断或 maxTurns 收尾。
   *
   * 注意：`packages/tool-agent` 不得新增对 app/src（片段渲染器）的反向依赖 ⇒ 此处直接
   * 注入 steering 原文（正文本身已是可执行指令），进度面经既有 `onThinkingDelta` 透出。
   */
  protected override async onSteering(entries: SteeringEntry[]): Promise<void> {
    for (const entry of entries) {
      this.opts.messages.push({ role: 'user', content: entry.text });
      this.opts.onThinkingDelta?.(entry.text, this.state.iteration);
    }
  }

  /**
   * P0-2（批次2，2026-12-04）：逐轮复检**日预算**（进程级日额度，与 `config.budget`
   * 的上下文窗口预算正交）。
   *
   * 修复前：子代理只在派生前闸门一次；运行中额度转 `locked` 时只能靠 `callLLM` 内的
   * `assertEntryBudget` **抛错**，骨架把它归为 `reasoning_error`（且子代理终止文案未覆盖
   * 该原因）⇒ 既不是 `budget_exhausted`，也没有可读归因。
   *
   * 现由骨架在每轮 reason 前判定；耗尽 ⇒ 置 `budget_exhausted` 相位并正常收尾。
   * `callLLM` 内的 `assertEntryBudget` 保留为调用边界的最后一道硬闸（同一判定式），
   * 两者不是两套规则（INV-EC-A1：预检与执行同源）。
   */
  protected override dailyBudgetAllowsNextTurn(): boolean {
    return getDailyBudget().canExecute(this.opts.toolContext?.sessionId);
  }

  protected async *reason(
    input: SubAgentLoopInput
  ): AsyncGenerator<ReActEvent, ReasonResult<unknown>> {
    // 外部消息注入（teammate 体系：每轮 LLM 调用前拉取投递消息）
    const incoming = input.messageSource?.() ?? [];
    if (incoming.length > 0) {
      this.opts.messages.push(...incoming);
      this.opts.onThinkingDelta?.(
        `[收到 ${incoming.length} 条外部消息]`,
        this.state.iteration
      );
    }
    this.opts.onProgressThinking?.(
      this.state.iteration + 1,
      this.config.maxIterations
    );

    const response = await this.opts.engine['callLLM'](
      this.opts.llmClient,
      this.opts.messages,
      this.opts.tools,
      this.opts.model,
      // G-01：会话归因（预算判定 + 记账）；无上下文时由 callLLM 兜底为 'subagent'
      this.opts.toolContext?.sessionId,
      // issue #970：把引擎 abortSignal 透传给在途 LLM 请求
      this.opts.abortSignal
    );
    this.opts.onUsage?.(response.usage);
    if (response.content) {
      this.opts.onThinkingDelta?.(response.content, this.state.iteration);
    }

    const toolCalls: ToolCallEntry[] = (response.tool_calls ?? []).map(
      (tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.arguments ?? {},
      })
    );
    // assistant 消息回填（含 tool_calls，act 的 tool 结果紧随其后）
    this.opts.messages.push({
      role: 'assistant',
      content: response.content || '',
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.input) },
      })),
    });
    return {
      text: response.content ?? '',
      toolCalls,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }

  protected async *act(
    calls: ToolCallEntry[]
  ): AsyncGenerator<ReActEvent, ActResult> {
    const results: ToolResultEntry[] = [];
    let anyAborted = false;
    for (const tc of calls) {
      // D3（2026-09-17）：中止时补齐——assistant 消息已带全部 tool_calls，未执行的
      // 调用必须回填 tool 结果消息（OpenAI 兼容协议要求 tool_call 与 tool 结果配对，
      // 否则 400 "tool_calls must be followed by tool messages"），并记为 aborted
      if (this.config.abortSignal?.aborted) {
        anyAborted = true;
        results.push({
          toolCallId: tc.id,
          name: tc.name,
          status: 'aborted',
          error: 'Execution aborted before tool run',
        });
        this.opts.messages.push({
          role: 'tool',
          content: JSON.stringify({ success: false, error: '工具执行被中止' }),
          tool_call_id: tc.id,
        });
        continue;
      }
      this.toolCallCount++;
      this.opts.onToolStart?.(
        tc.name,
        tc.id,
        this.state.iteration,
        this.toolCallCount
      );
      // D3（2026-09-17）：executeToolCall 返回结构化结果——工具缺失/执行异常
      // （ok=false）不再被上报为全成功
      const { ok, content, failureKind } = await this.opts.engine[
        'executeToolCall'
      ](
        {
          id: tc.id,
          name: tc.name,
          arguments: (tc.input ?? {}) as Record<string, unknown>,
        },
        this.opts.toolInstances,
        this.opts.toolContext
      );
      this.opts.messages.push({
        role: 'tool',
        content,
        tool_call_id: tc.id,
      });
      this.opts.onToolResult?.(
        tc.name,
        tc.id,
        content,
        this.state.iteration,
        ok
      );
      results.push({
        toolCallId: tc.id,
        name: tc.name,
        status: ok ? 'success' : 'error',
        output: content,
        // P2-1（2026-10-27）：分型进结果，`classifyTurn()` 才能区分
        // 「环境阻塞」（2 轮收口）与「模型无效输出/工具自身失败」（3 轮收口）。
        failureKind,
      });
    }
    return {
      results,
      allSucceeded: results.every((r) => r.status === 'success'),
      anyAborted,
    };
  }

  protected shouldContinue(
    _input: SubAgentLoopInput,
    result: ReasonResult<unknown>
  ): boolean {
    return result.toolCalls.length > 0;
  }

  protected finalize(): SubAgentLoopResult {
    const lastAssistant = [...this.opts.messages]
      .reverse()
      .find((m) => m.role === 'assistant');
    const output =
      typeof lastAssistant?.content === 'string' ? lastAssistant.content : '';
    // L4（2026-09-06）：终止语义单一判别（骨架 getTerminationReason 按 phase/abort/iteration 派生）。
    const terminationReason = this.getTerminationReason();
    // P2-3（批次8）：穷尽文案，所有非 completed 终态都必须有可读归因。
    const error = describeSubAgentTermination(
      terminationReason,
      this.config.maxIterations,
      this.state.lastError
    );
    return {
      completed: terminationReason === 'completed',
      output,
      toolCallCount: this.toolCallCount,
      turnsUsed: this.state.iteration,
      terminationReason,
      error,
    };
  }
}

/**
 * 创建默认子代理引擎实例
 */
let defaultEngine: SubAgentEngine | null = null;

export function getSubAgentEngine(): SubAgentEngine {
  if (!defaultEngine) {
    defaultEngine = new SubAgentEngine();
  }
  return defaultEngine;
}

export function setSubAgentEngine(engine: SubAgentEngine): void {
  defaultEngine = engine;
}
