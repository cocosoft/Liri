// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * taorContext —— 非流式 TAORLoop 依赖装配（ChatManager 拆分批 U-22/S5）
 *
 * **来源**：从 `ChatManager.ts` 外移 `_buildTAORContext`（120 行，批次4 sendMessage 路径）。
 *
 * **职责（单一：把宿主能力装配成 `ChatManagerTAORContext`）**：
 *   工具注册表可见性（`requiresUserInteraction`）→ 待处理交互 → 模型请求（发送前投影 +
 *   截断）→ 工具执行 → 消息落盘 → 进度/工具回调 → 守卫补发事件通道（appendStreamEvent /
 *   tailSeq / flush）。
 *
 * **行为等价**：日志文案、投影告警、tool_calls 归一（arguments 字符串 → 对象）逐字未变。
 */

import { messageProjector } from '@modules/context';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveUsageModelName } from '@modules/ai';
import type { ChatMessage, ParsedToolCall, ToolDefinition } from '@modules/ai';
import type { ChatManagerTAORContext } from '@modules/query';
import { recordDailyBudgetFromUsage } from '@modules/query';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message.js';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract';
// 2026-12-06（P1）：TAOR 每轮 provider 调用也要有 request 边界（与流式路径同源）
import {
  startRequest,
  finishRequest,
  endRequest,
} from '../services/requestBoundary';
import { REQUEST_END_OUTCOME } from '@modules/session/types/eventPayloads';
// S4（2026-10-19）：条目形状收敛到单一真源（含 `expiresAt`）
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
// 2026-10-23（`/effort` 第二步）：会话元数据 → 本轮思考配置
import { resolveThinkingForSession } from '../replyEffort';
import {
  resolveMaxOutputTokens,
  resolveToolRoundOutputBudget,
} from '../services/ChatHelper';
import { resolveAttemptPolicy } from '../attempt/attemptPolicy';
// 2026-12-03：已落盘消息 → TAOR 判重指纹（避免非流式轮次重复落盘历史）
import { declaredToolCallsOf } from './resumeMessageOrder';

const logger = getLogger('chat:manager');

/**
 * 该模型是否支持思考（DB `capabilities` 含 `thinking`）。
 *
 * 2026-10-23（`/effort` 第二步）：按 `model-usage.md` 的口径，思考能力**只认 DB 能力位**，
 * 不按模型名硬编码。动态导入以免 chat → ai 的静态耦合与启动面增长。
 */
async function modelSupportsThinking(
  model: string | undefined
): Promise<boolean> {
  if (!model) return false;
  try {
    const [{ modelSupportsCapability }, { ModelCapability }] =
      await Promise.all([
        import('../../ai/models/ModelConfigs'),
        import('../../ai/models/types'),
      ]);
    return modelSupportsCapability(model, ModelCapability.THINKING);
  } catch {
    // 能力表不可用（早期启动 / DB 未就绪）⇒ 不注入，保持既有行为
    return false;
  }
}

export interface TaorContextDeps {
  /** 工具可见性（未知工具 ⇒ undefined） */
  getToolInteraction: (
    name: string
  ) => { requiresUserInteraction: () => boolean } | undefined;
  pendingInteractions: Map<string, PendingInteractionEntry>;
  getClientForModel: (model?: string) => {
    sendMessage: (
      messages: ChatMessage[],
      options?: Record<string, unknown>
    ) => Promise<{
      content: unknown;
      /** provider 回显的**实际**模型名（金额台账取价/归因用） */
      model?: string;
      tool_calls?: ParsedToolCall[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    }>;
    /**
     * provider 级默认模型（纯读，零副作用）。
     * `options.model` 缺失时用于金额台账归因（`ToolAwareClient.getConfiguredModel`）。
     */
    getConfiguredModel?: () => string | undefined;
  };
  executeTool: (
    toolCall: ToolCall,
    opts?: {
      useErrorHandler?: boolean;
      onProgress?: (progress: {
        toolUseID: string;
        data: Record<string, unknown>;
      }) => void;
      /** PTC：本轮模型可见工具名（wire-safe） */
      visibleToolNames?: readonly string[];
    }
  ) => Promise<ToolResult>;
  createToolResultMessage: (
    toolResult: {
      toolCallId: string;
      toolName: string;
      result: unknown;
      error?: string;
      failureKind?: ToolFailureKind;
    },
    options: { sessionId: string }
  ) => Message;
  createAssistantMessage: (
    content: string,
    options: { sessionId: string; metadata?: Record<string, unknown> }
  ) => Message;
  /**
   * 2026-12-06：**必须可 await** —— 声明先于结果落盘是 `tool/result.callSeq`
   * 正确回填的前提（此前 fire-and-forget ⇒ 结果先于声明写入、callSeq 被填成自身 seq）。
   */
  addAndPersistMessage: (sessionId: string, message: Message) => Promise<void>;
  appendStreamEvent: (
    sessionId: string,
    event: LiriEvent
  ) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  flushPendingPersists: () => Promise<void>;
  /** 2026-12-25：读取会话事件（step 边界消费持久化输入队列） */
  readSessionEvents?: (sessionId: string) => Promise<LiriEvent[]>;
  /** 2026-12-25：语义耐久屏障 */
  ensureDurabilityBarrier?: (
    sessionId: string,
    boundary: string
  ) => Promise<void>;
  /**
   * 读取**已落盘**的会话消息（2026-12-03）。
   *
   * 非流式 TAOR 的 `persistMessages` 会收到含全部上下文的 `this.messages`；
   * 宿主把当前会话消息投影传进来后，适配器据此预置判重指纹，避免旧历史被重复落盘。
   * 未提供 ⇒ 空集（保持旧行为，仅影响判重精度）。
   */
  getExistingMessages?: (sessionId: string) => Message[];
  /**
   * 读取会话元数据（2026-10-23，`/effort` 第二步）。
   *
   * 用于把 `effortLevel` / `thinkingBudget` 解析成本轮 `thinking` 配置；
   * **未提供 ⇒ 不注入**（行为与接线前逐字一致）。
   */
  getSessionMetadata?: (
    sessionId: string
  ) => Record<string, unknown> | undefined;
  /**
   * P2（2026-12-06）：当前会话**正在执行的计划步骤**（无 ⇒ null）。
   *
   * 计划步骤的 assistant/tool 消息据此带上 `{ planId, stepId, isTaskMessage: true }`
   * ⇒ 前端可默认折叠过程文本，审计/回放也能把消息归属到具体计划步骤。
   */
  getRunningStep?: (
    sessionId: string
  ) => { planId: string; stepId: string } | null;
  /**
   * B20 P2-2（2026-12-16）：主链用量记账唯一入口（会话 totalTokens/totalCost、预算/成本、
   * 用量 `metric/timing` 与目标入账）。提供时替换下方 fallback 旧记账，使 TAOR 与非流式
   * /流式路径同口径；未提供（单测/嵌入）⇒ 保持旧 `finishRequest(usage)` + 日预算 fallback。
   */
  recordChatResponseUsage?: (
    sessionId: string,
    usage: Record<string, number> | null | undefined,
    requestId?: number,
    model?: string
  ) => void;
  /**
   * P0-2（#1817 补线，2026-12-29）：模型主动压缩钩子（宿主装配；未提供 ⇒ 不启用）。
   * 返回压缩后的消息数组；未请求 / 未生效 ⇒ null。
   */
  maybeRunModelRequestedCompaction?: (
    messages: ChatMessage[]
  ) => Promise<ChatMessage[] | null>;
}

/** 构建 TAORLoopDeps 上下文（批次4：sendMessage 路径）。 */
export function buildTAORContext(
  sessionId: string,
  toolDefinitions: ToolDefinition[],
  options: SendMessageOptions | undefined,
  deps: TaorContextDeps
): ChatManagerTAORContext {
  // B-6 补发（2026-08-23）：注入 TAOR 事件通道前记录通道可用性，
  // 便于排查"守卫拦截无 tool/canceled 终态"（通道未注入/丢失）问题。
  logger.info('chat:manager 注入 TAOR 事件通道（B-6 补发）', {
    sessionId,
    appendStreamEvent: typeof deps.appendStreamEvent,
    flushPendingPersists: typeof deps.flushPendingPersists,
    hasOptions: !!options,
    hasToolDefinitions: toolDefinitions.length > 0,
  });
  return {
    sessionId,
    // B7（2026-11-09，设计稿 §5-4）：会话元数据下发，供适配器判定 demand 问询预算
    sessionMetadata: deps.getSessionMetadata?.(sessionId),
    toolDefinitions,
    // v0.5：注入 toolRegistry + pendingInteractions，支持非流式路径 requiresUserInteraction 检测
    toolRegistry: deps.getToolInteraction
      ? {
          getTool: (name: string) => deps.getToolInteraction(name),
        }
      : undefined,
    pendingInteractions: deps.pendingInteractions,
    sendModelRequest: async (messages, opts) => {
      // A1（2026-08-31 对标 PilotDeck P1-1）：发送前投影——修复 tool 配对 + 安全截断，
      // 防 provider 拒收（降级/非流式路径，对齐 ChatManagerTAORAdapter 主路径）
      const projected = messageProjector.project(
        messages as unknown as ChatMessage[]
      );
      if (projected.warnings.length > 0) {
        logger.warn('chatManager:projector warnings', {
          count: projected.warnings.length,
          warnings: projected.warnings.slice(0, 5),
        });
      }
      const client = deps.getClientForModel(options?.model);
      // 2026-12-06（P1）：每轮 provider 调用落 request/start，结束落请求级 metric/timing
      //（与流式路径同一实现，见 `services/requestBoundary.ts`）。此前 TAOR 整轮只有
      // 首轮一个 request/start ⇒ 前端/回放看不出后面 59 轮在跑什么。
      const requestStartedAt = Date.now();
      const appendEvent = (sid: string, event: LiriEvent) =>
        deps.appendStreamEvent(sid, event);
      const requestId = await startRequest(appendEvent, sessionId, {
        model: options?.model ?? client.getConfiguredModel?.(),
        reason: 'chat',
      });
      // 2026-10-23（`/effort` 第二步）：会话 effort/thinkingBudget → 本轮 thinking 配置。
      // 模型不具备 `thinking` 能力 ⇒ 不注入；元数据缺失 / auto ⇒ 不注入（零行为变更）。
      const thinking = resolveThinkingForSession(
        deps.getSessionMetadata?.(sessionId),
        await modelSupportsThinking(options?.model)
      );
      const response = await client
        .sendMessage(projected.messages, {
          ...options,
          ...(thinking ? { thinking } : {}),
          // BUG-C 第二轮复验（2026-10-27）：TAOR 的 `maxOutputTokens`（首轮归一值 / 翻倍重试）
          // 此前被**静默丢弃**（只取 `opts.tools`）⇒ 工具轮仍按 provider 默认 4096 截断。
          // 2026-12-21（session_mxwgk0nxb19b04f959）：与 ReAct 流式工具轮同口径 ——
          // 思考型模型推理与工具参数共享输出上限，经统一纯函数保底 16KiB（防推理吃光预算）。
          ...(typeof opts?.maxOutputTokens === 'number' &&
          opts.maxOutputTokens > 0
            ? {
                maxTokens: resolveToolRoundOutputBudget({
                  model: options?.model ?? client.getConfiguredModel?.(),
                  clientMaxTokens: opts.maxOutputTokens,
                  dbMaxOutputTokens: resolveMaxOutputTokens(
                    options?.model ?? client.getConfiguredModel?.()
                  ),
                  defaultMaxTokens: opts.maxOutputTokens,
                  outputCeiling:
                    resolveAttemptPolicy('step').maxOutput.maxOutputLimit,
                }),
              }
            : {}),
          tools: (opts?.tools as Array<Record<string, unknown>>)?.length
            ? (opts?.tools as unknown as ToolDefinition[])
            : undefined,
        })
        .catch(async (err: unknown) => {
          // L3（2026-12-12）：本请求以失败收口 —— 每条 start 必配一条 end（INV-EC-O6）
          await endRequest(appendEvent, sessionId, requestId, {
            outcome: REQUEST_END_OUTCOME.error,
          });
          throw err;
        });
      // 模型名取本轮实际模型：options.model 优先，缺失/占位时用响应体回显兜底
      // （复用 StreamPipeline/sendMessageFlow 同一助手，数出同源）。
      const usageModel = resolveUsageModelName(
        options?.model ?? client.getConfiguredModel?.(),
        response.model
      );
      // B20 P2-2（2026-12-16）：TAOR 工具轮走主链唯一记账入口（会话 totalTokens/totalCost、
      // 预算/成本、用量 metric/timing 一次记全）；延迟条只带 duration，与用量条共享 requestId。
      if (deps.recordChatResponseUsage) {
        deps.recordChatResponseUsage(
          sessionId,
          response.usage as Record<string, number> | undefined,
          requestId,
          usageModel
        );
        await finishRequest(appendEvent, sessionId, requestId, {
          durationMs: Date.now() - requestStartedAt,
        });
      } else {
        // 未注入记账端口（单测/嵌入）⇒ 保持旧行为：一条 metric/timing 含用量+延迟
        await finishRequest(appendEvent, sessionId, requestId, {
          usage:
            (response.usage as Record<string, unknown> | undefined) ?? null,
          durationMs: Date.now() - requestStartedAt,
        });
        recordDailyBudgetFromUsage(response.usage, sessionId, usageModel);
      }
      // L3（2026-12-12）：本请求以成功收口（与上方失败分支成对）
      await endRequest(appendEvent, sessionId, requestId, {
        outcome: REQUEST_END_OUTCOME.success,
      });
      return {
        content:
          typeof response.content === 'string'
            ? response.content
            : JSON.stringify(response.content),
        tool_calls: response.tool_calls?.map((tc: ParsedToolCall) => ({
          id: tc.id,
          name: tc.name,
          arguments:
            typeof tc.arguments === 'string'
              ? JSON.parse(tc.arguments)
              : tc.arguments,
        })),
        usage: response.usage,
      };
    },
    executeTool: (toolCall, opts) => deps.executeTool(toolCall, opts),
    // 2026-12-03：把已落盘消息投影成 TAOR 判重所需的轻量形状（不复制 blocks/正文大对象）
    existingMessages: deps.getExistingMessages?.(sessionId)?.map((m) => {
      const declared = declaredToolCallsOf(m);
      return {
        role: m.role,
        content: typeof m.content === 'string' ? m.content : '',
        ...(declared
          ? {
              tool_calls: declared.map((tc) => ({
                id: String(tc.id ?? ''),
              })),
            }
          : {}),
        ...(typeof m.toolCallId === 'string'
          ? { tool_call_id: m.toolCallId }
          : {}),
      };
    }),
    // 2026-12-06：改为 async + await —— 保证 assistant 声明先于工具结果落盘，
    // 否则 `tool/result` 的 callSeq 回填会因 tool_callSeqMap 尚未登记而错位。
    persistMessage: async (sid, content, role, toolCallId, metadata) => {
      const isToolError =
        role === 'tool' &&
        (metadata as { isError?: unknown } | undefined)?.isError === true;
      const meta = metadata as
        | { error?: unknown; failureKind?: unknown; toolName?: unknown }
        | undefined;
      // P2（2026-12-06）：计划步骤归属随消息落盘（assistant/tool 共用）。
      // 无正在执行的步骤 ⇒ 原样透传，不伪造任务标记。
      const runningStep = deps.getRunningStep?.(sid);
      const planMetadata = runningStep
        ? {
            planId: runningStep.planId,
            stepId: runningStep.stepId,
            isTaskMessage: true,
          }
        : undefined;
      const mergedMetadata = planMetadata
        ? { ...(metadata ?? {}), ...planMetadata }
        : metadata;
      const msg =
        role === 'tool'
          ? deps.createToolResultMessage(
              {
                toolCallId: toolCallId || '',
                toolName:
                  typeof meta?.toolName === 'string' ? meta.toolName : '',
                result: content,
                // 2026-12-01：失败必须带 error/failureKind —— 此前恒 undefined，
                // TAOR 路径的拒绝/跳过全部按"成功"落盘（isError 永假）。
                ...(isToolError
                  ? {
                      error:
                        typeof meta?.error === 'string'
                          ? meta.error
                          : String(meta?.error ?? content),
                    }
                  : {}),
                // §8（2026-12-01）：非失败形态的归因（如 not_found）也必须透传 ——
                // 此前只在 isToolError 分支取 failureKind ⇒ 事实性"不存在"永远无分类。
                ...(typeof meta?.failureKind === 'string'
                  ? { failureKind: meta.failureKind as ToolFailureKind }
                  : {}),
              },
              // 2026-12-06：把消息 metadata 一并交给唯一构造点（此前丢弃 ⇒
              // `deduped` / `planId` / `stepId` 不进 messages/events）。
              {
                sessionId: sid,
                ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
              }
            )
          : deps.createAssistantMessage(content, {
              sessionId: sid,
              metadata: mergedMetadata,
            });
      await deps.addAndPersistMessage(sid, msg);
    },
    onProgress: options?.onProgress
      ? (p) =>
          options.onProgress!(
            p as {
              stage:
                | 'completed'
                | 'analyzing'
                | 'tool_executing'
                | 'generating';
              message: string;
              toolName?: string;
            }
          )
      : undefined,
    onToolCall: options?.onToolCall
      ? (event, name, id, detail) =>
          options.onToolCall!(event as 'start' | 'end', name, id, detail)
      : undefined,
    // B-2 补发（2026-08-23）：TAOR 守卫拦截时补发 tool/canceled 事件的事件通道
    appendStreamEvent: (sid, event) =>
      deps.appendStreamEvent(sid, event as unknown as LiriEvent),
    flushPendingPersists: () => deps.flushPendingPersists(),
    ...(deps.readSessionEvents
      ? {
          readSessionEvents: (sid: string) =>
            deps.readSessionEvents!(sid) as unknown as Promise<
              Array<{
                type: string;
                seq: number;
                time: number;
                data?: Record<string, unknown>;
              }>
            >,
        }
      : {}),
    ...(deps.ensureDurabilityBarrier
      ? {
          ensureDurabilityBarrier: (sid: string, boundary: string) =>
            deps.ensureDurabilityBarrier!(sid, boundary),
        }
      : {}),
    // P0-2（#1817 补线，2026-12-29）：模型主动压缩钩子（宿主未装配 ⇒ 不注入，行为不变）
    ...(deps.maybeRunModelRequestedCompaction
      ? {
          maybeCompactModelRequested: deps.maybeRunModelRequestedCompaction,
        }
      : {}),
  };
}
