/**
 * ChatManagerTAORAdapter — ChatManager → TAORLoop 适配器
 *
 * 批次 4：将 ChatManager 的能力封装为 TAORLoopDeps 接口，
 * 使 TAORLoop 可以编排 ChatManager 的工具调用循环。
 *
 * TAORLoop 统一编排已常驻（ENABLE_LOOP_V8_PHASE2 灰度开关于阶段 3 退役，2026-09-01）——L5 注释清理 2026-09-06
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { messageProjector } from '@modules/context-engine/projection/MessageProjector';
import type {
  ToolCall,
  ToolFailureKind,
  ToolResult,
} from '@modules/session/types/tool.js';
import type {
  ChatMessage,
  ToolDefinition,
} from '@openliri/infra/utils/aiContract';
import type { TAORLoopDeps } from './TAORLoop.js';
import { createTAORLoopDeps } from './TAORLoop.js';
import { CascadeAbortManager } from './CascadeAbortManager.js';
import type { ToolCallEventDetail } from '@modules/session/types/message.js';
import type { QuestionData, QuestionOption } from '@shared/types/chat-stream';
import { getChatSupportPort } from '@openliri/service/ports/chatSupportPort';
import { withDeadline } from '@openliri/infra/utils/withDeadline';
import { PENDING_INTERACTION_TTL_MS } from '@openliri/infra/constants';
// 2026-11-07（方案 §13）：tool_search 命中后把工具定义补进本轮（TAOR/batch 路径）
import { expandToolDefinitionsWithDiscovered } from '@modules/tool/discoveredTools';
import { getToolRegistry } from '@openliri/tool/ToolRegistry';
import {
  createPendingInteractionEntry,
  hasActivePendingInteraction,
  type PendingInteractionEntry,
} from '@openliri/infra/utils/pendingInteractions';

const logger = getLogger('query:chatManagerTAORAdapter');

/**
 * 统一 assistant 声明的**落盘形状**（2026-11-25 真机 `session_mww15fnr1f4e56775e`）。
 *
 * TAOR 循环内部的 `msg.tool_calls` 是 `{id,name,arguments}`（`ParsedToolCall` 形状），
 * 而首轮/流式路径落盘的是 OpenAI `{id,type:'function',function:{name,arguments}}`。
 * 原实现把内部形状原样写进 `metadata.tool_calls` ⇒ 同一会话的消息文件里两种形状并存，
 * 续跑侧只认 `tc.function.arguments` ⇒ 审批后自动续跑抛 TypeError。
 *
 * 本函数只补形状、不改语义：`arguments` 统一字符串化，缺字段补空串；已是 OpenAI 形状的
 * 条目**逐字保留**（幂等，避免二次改写）。
 */
export function toPersistedToolCallDeclarations(
  calls: readonly unknown[]
): Array<Record<string, unknown>> {
  return calls.map((raw) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const fn =
      entry['function'] && typeof entry['function'] === 'object'
        ? (entry['function'] as Record<string, unknown>)
        : undefined;
    if (fn) {
      return {
        id: typeof entry['id'] === 'string' ? entry['id'] : '',
        type: 'function',
        function: {
          name: typeof fn['name'] === 'string' ? fn['name'] : '',
          arguments:
            typeof fn['arguments'] === 'string'
              ? fn['arguments']
              : JSON.stringify(fn['arguments'] ?? {}),
        },
      };
    }
    return {
      id: typeof entry['id'] === 'string' ? entry['id'] : '',
      type: 'function',
      function: {
        name: typeof entry['name'] === 'string' ? entry['name'] : '',
        arguments:
          typeof entry['arguments'] === 'string'
            ? entry['arguments']
            : JSON.stringify(entry['arguments'] ?? {}),
      },
    };
  });
}

/**
 * 安全序列化（第三轮复查，对齐 ReActToolLoop 遗漏 3）：
 * ToolResult.result 类型为 unknown，工具可返回任意结构；循环引用/BigInt 会抛
 * TypeError → 被 executeTools 的 catch 误报"工具失败"并可能触发级联中止。
 * 失败降级为空串（SlowOperationDetector.safeStringify 为异步慢操作检测语义，不适用）。
 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch (err) {
    // 序列化失败（循环引用/BigInt 等异常结构）：降级空串，记录来源便于排查
    logger.warn('taorAdapter:safeStringify failed', {
      error: String(err),
      valueType: typeof value,
    });
    return '';
  }
}

// ─── ChatManager 暴露给适配器的能力接口 ────────────────

export interface ChatManagerTAORContext {
  /** 非流式 LLM 调用（sendMessage 路径） */
  sendModelRequest: (
    messages: ChatMessage[],
    options?: Record<string, unknown>
  ) => Promise<{
    content: string;
    tool_calls?: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  }>;

  /** 单个工具执行 */
  executeTool: (
    toolCall: ToolCall,
    opts?: {
      useErrorHandler?: boolean;
      /** PTC：本轮模型可见工具名（wire-safe） */
      visibleToolNames?: readonly string[];
    }
  ) => Promise<ToolResult>;

  /** 消息持久化 */
  persistMessage: (
    sessionId: string,
    content: string,
    role: string,
    toolCallId?: string,
    metadata?: Record<string, unknown>
  ) => Promise<void>;

  /** 会话 ID */
  sessionId: string;

  /**
   * P0-2（#1817 补线，2026-12-29）：模型主动请求的受控压缩（宿主注入；可选）。
   * 返回压缩后的消息数组表示已应用；未请求 / 未生效 / 未注入 ⇒ `null`。
   */
  maybeCompactModelRequested?: (
    messages: ChatMessage[]
  ) => Promise<ChatMessage[] | null>;

  /**
   * B7（2026-11-09，设计稿 §5-4）：会话元数据 —— 供 demand 问询预算判定（缺省 ⇒ 非 demand）。
   */
  sessionMetadata?: unknown;

  /**
   * 2026-11-09：**外层已落盘**的种子轮 tool_call id 列表。
   *
   * 非流式路径的第一响应由 `ChatOrchestrator` 先落一份（清洗版），TAOR 若再落一份，
   * 历史里就出现同一批 id 的重复声明 ⇒ 回放配对错乱（工具结果被当无主结果剥离）。
   * 适配器据此预置判重指纹，保证「一轮一写」。
   */
  seedToolCallIds?: string[];

  /**
   * 2026-12-03：**已落盘**的历史消息（会话当前 messages 的轻量投影）。
   *
   * 非流式 TAOR 的 `this.messages` 含**整段上下文**，`persistMessages` 每次都会遍历；
   * 若不预置历史指纹，重启后的首个非流式轮次会把旧 assistant/tool 全部重新落盘
   * （真机 `session_mx750bpp9ba2bf2918`：一次重复写入 11 条，历史 166 → 226 行）。
   * 指纹口径与 `fingerprintOf` 同一实现（assistant 按 tool_call id 集合 / 可见正文；
   * tool 按 `tool_call_id`）。
   */
  existingMessages?: Array<{
    role: string;
    content?: string;
    tool_calls?: Array<{ id?: string }>;
    tool_call_id?: string;
  }>;

  /** 工具定义列表 */
  toolDefinitions: ToolDefinition[];

  /** 工具注册表（用于交互检查，v0.5 新增） */
  toolRegistry?: {
    getTool(name: string):
      | {
          requiresUserInteraction?: () => boolean;
        }
      | undefined;
  };

  /** 待处理交互 Map（v0.5 新增：requiresUserInteraction 工具等待用户答案） */
  pendingInteractions?: Map<string, PendingInteractionEntry>;

  /** 进度通知回调 */
  onProgress?: (progress: {
    stage: string;
    message: string;
    toolName?: string;
  }) => void;
  /** 工具执行回调 */
  onToolCall?: (
    event: string,
    toolName: string,
    toolCallId: string,
    detail?: ToolCallEventDetail
  ) => void;
  /** 用量回调 */
  onUsage?: (usage: Record<string, unknown>) => void;
  /** 流式 chunk 透传（streamMessage 路径使用） */
  onStreamChunk?: (chunk: unknown) => void;
  /**
   * 事件写入通道（可选，B-2 补发）：TAOR 守卫拦截时补发 tool/canceled 终态用。
   * 由 ChatManager._buildTAORContext 绑定 this.appendStreamEvent。
   */
  appendStreamEvent?: (
    sessionId: string,
    event: {
      type: string;
      seq: number;
      time: number;
      sessionId: string;
      data: Record<string, unknown>;
    }
  ) => Promise<{ ok: boolean }>;
  /** 当前会话事件尾号（可选）：补发 tool/canceled 时分配 seq 用 */
  getStreamTailSeq?: (sessionId: string) => Promise<number>;
  /** 2026-12-25：读取会话事件（持久化输入队列消费） */
  readSessionEvents?: (sessionId: string) => Promise<
    Array<{
      type: string;
      seq: number;
      time: number;
      data?: Record<string, unknown>;
    }>
  >;
  /** 2026-12-25：语义耐久屏障 */
  ensureDurabilityBarrier?: (
    sessionId: string,
    boundary: string
  ) => Promise<void>;
  /** 等待待处理落盘完成（可选）：补发前确保 tool_call 事件已写入 */
  flushPendingPersists?: () => Promise<void>;
}

// ─── 工厂函数 ──────────────────────────────────────────

/**
 * 基于 ChatManager 上下文创建 TAORLoopDeps
 *
 * 封装 ChatManager 的 LLM 调用、工具执行、消息持久化能力，
 * 提供给 TAORLoop.run() 使用。
 */
export function createChatManagerTAORDeps(
  ctx: ChatManagerTAORContext
): TAORLoopDeps {
  // P1-5: 级联中止管理器 — Bash/写操作错误 → 中止本轮所有兄弟工具
  const cascadeManager = new CascadeAbortManager();

  // P0-2 修复（2026-08-20 渠道排查）：persistMessages 原实现全量无差别 append，
  // TAOR 每轮把整个 messages 数组（含全部历史）重新持久化 → 会话文件重复膨胀
  // （33 行中 18 行重复）、上下文 token 同步膨胀。改为内容指纹判重，只持久化新消息。
  const persistedFingerprints = new Set<string>();
  // 2026-11-09：种子轮声明（外层已落盘）预置指纹，与下方 fingerprintOf 同口径（按 id 归并）
  if (ctx.seedToolCallIds && ctx.seedToolCallIds.length > 0) {
    persistedFingerprints.add(
      `assistant|tools|${[...ctx.seedToolCallIds].sort().join(',')}`
    );
  }
  const fingerprintOf = (msg: ChatMessage): string => {
    const toolCallId = (msg as { tool_call_id?: string }).tool_call_id ?? '';
    // 2026-11-09：带工具调用的 assistant 只按 **call id 集合** 归并 —— 同一轮可能由外层
    // （清洗正文 + 嵌套 function 形状）与 TAOR（原始正文 + 扁平形状）各构造一份，
    // 按内容/形状取指纹会把同一轮算成两条 ⇒ 历史出现同 id 的重复声明。
    const callIds = (msg.tool_calls ?? [])
      .map((tc) => tc.id)
      .sort()
      .join(',');
    if (msg.role === 'assistant' && callIds) {
      return `assistant|tools|${callIds}`;
    }
    // 2026-12-03：assistant 正文按**落盘同一口径**（去内联思考后可见正文）取指纹 ——
    // 预置历史指纹与本次落盘必须可比，否则 `<think>` 会让同一条历史被当成新消息。
    if (msg.role === 'assistant') {
      const raw =
        typeof msg.content === 'string'
          ? msg.content
          : JSON.stringify(msg.content ?? '');
      return `assistant||${getChatSupportPort().stripThinkResponseTags(raw).trim()}`;
    }
    // 2026-12-03：工具结果按 `tool_call_id` 归并 —— 持久化侧可能因限额改写正文
    //（spill 到 tool-results 文件），按内容取指纹会把同一结果误判为新消息。
    if (msg.role === 'tool' && toolCallId) {
      return `tool|${toolCallId}`;
    }
    return `${msg.role}|${toolCallId}|${
      typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content)
    }`;
  };

  /**
   * 2026-12-03：**已落盘历史**的指纹序列（顺序敏感）。
   *
   * 非流式 TAOR 的 `this.messages` 含整段上下文（system + 历史 + 本轮）；
   * `persistMessages` 每次都会遍历它。用"连续窗口匹配"识别历史段并整体跳过：
   * - 不用全局内容集合判重（否则跨轮重复的短回复会被误吞）；
   * - 不假设历史在数组开头（API 消息可能带 system 前缀）。
   */
  const existingFingerprints = (ctx.existingMessages ?? []).map((existing) =>
    fingerprintOf({
      role: existing.role,
      content: existing.content ?? '',
      tool_calls: (existing.tool_calls ?? []).map((tc) => ({
        id: tc.id ?? '',
      })),
      ...(existing.tool_call_id ? { tool_call_id: existing.tool_call_id } : {}),
    } as unknown as ChatMessage)
  );

  /** 在 `messages` 中定位与已落盘历史**连续匹配**的窗口（找不到 ⇒ null） */
  const findHistoryWindow = (
    messages: ChatMessage[]
  ): { start: number; end: number } | null => {
    const size = existingFingerprints.length;
    if (size === 0 || messages.length < size) return null;
    for (let start = 0; start + size <= messages.length; start++) {
      let matched = true;
      for (let i = 0; i < size; i++) {
        if (fingerprintOf(messages[start + i]) !== existingFingerprints[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return { start, end: start + size };
    }
    return null;
  };

  return createTAORLoopDeps({
    // ── callModel：将非流式 LLM 调用包装为 AsyncGenerator ──
    callModel: async function* (
      messages: ChatMessage[],
      _signal: AbortSignal,
      opts?: { maxOutputTokens?: number }
    ) {
      try {
        // A1 发送前投影：修复 tool 配对 + 安全截断，防 provider 拒收（对标 PilotDeck MessageProjector）
        const projected = messageProjector.project(messages);
        if (projected.warnings.length > 0) {
          logger.warn('taorAdapter:projector warnings', {
            count: projected.warnings.length,
            warnings: projected.warnings.slice(0, 5),
          });
        }

        // 2026-12-25：非流式模型请求前同样执行语义耐久屏障（fail-closed）
        await ctx.ensureDurabilityBarrier?.(
          ctx.sessionId,
          'before_model_request'
        );

        const response = await ctx.sendModelRequest(projected.messages, {
          tools:
            ctx.toolDefinitions.length > 0 ? ctx.toolDefinitions : undefined,
          // C1：max_output 翻倍重试时透传输出上限
          ...(opts?.maxOutputTokens
            ? { maxOutputTokens: opts.maxOutputTokens }
            : {}),
        });

        // 2026-11-09（非流式工具轮后空回复，真机 `session_mw90qvsv11cd12eebc`）：
        // 工具调用必须以**单数** `toolCall` 逐块 yield —— `TAORLoop._collectCallModel`
        // 只按 `chunk.toolCall` 聚合（见 `tasks/lro/stepExecution.ts` 同款正例）。
        // 此前这里 yield 的是**复数** `tool_calls`，被聚合层结构性忽略 ⇒ 除 seed 轮外
        // 每一轮工具调用都"消失"：模型反复请求 file_read，`reason()` 却拿到空
        // toolCalls ⇒ 误判「空回复」重试 ⇒ 最终兜底文案（executeTools 永不触达）。
        if (response.content) {
          yield { type: 'text', content: response.content };
        }
        for (const tc of response.tool_calls ?? []) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            },
          };
        }
        // 真实输入量以独立块回传（TAORLoop 只读 `chunk.usage.prompt_tokens`），须在 `done` 之前
        if (response.usage?.prompt_tokens) {
          yield {
            type: 'usage',
            usage: { prompt_tokens: response.usage.prompt_tokens },
          };
        }
        yield { type: 'done' };
      } catch (error) {
        await handleError(error, {
          module: 'query:taorAdapter',
          action: 'callModel',
        });
        throw error;
      }
    },

    // ── executeTools：逐个执行工具调用 ──
    executeTools: async (
      toolCalls: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }>,
      taorSignal: AbortSignal
    ) => {
      const results: Array<{
        toolCallId?: string;
        toolName?: string;
        result?: unknown;
        error?: string;
        /** LRO-D5（2026-10-26）：失败分类透传（权限拒绝/安全拦截/工具自身失败） */
        failureKind?: ToolFailureKind;
        /** P1-C（2026-12-06）：结构化标记（如 `searchNoMatch`）透传 */
        metadata?: Record<string, unknown>;
      }> = [];

      // P1-5: 级联中止 — 启动新一轮，创建 cascade controller
      const cascadeController = cascadeManager.startRound();
      // 合并 TAORLoop 和 cascade 两个 signal
      const combinedSignal = AbortSignal.any([
        taorSignal,
        cascadeController.signal,
      ]);

      // P1-5: 遍历前检查是否已被中止
      if (combinedSignal.aborted) {
        logger.warn('TAOR executeTools 启动前已被中止，跳过全部工具', {
          sessionId: ctx.sessionId,
          toolCount: toolCalls.length,
          toolNames: toolCalls.map((tc) => tc.name),
        });
        for (const tc of toolCalls) {
          results.push({
            toolCallId: tc.id,
            toolName: tc.name,
            error: 'Aborted: cascade abort triggered by sibling tool failure',
            // 2026-12-01（真机 `session_mx4j7x0gb232b2c97b`）：级联中止属 `aborted`
            // （Q5 中性分型），此前落 `isError=true` 但归因空。
            failureKind: 'aborted',
          });
        }
        return results;
      }

      const onAbort = new Promise<never>((_, reject) => {
        const handler = () => {
          reject(new DOMException('Aborted by cascade abort', 'AbortError'));
        };
        if (combinedSignal.aborted) {
          handler();
        } else {
          combinedSignal.addEventListener('abort', handler, { once: true });
        }
      });

      for (const tc of toolCalls) {
        // P1-5: 每个工具启动前检查中止信号
        if (combinedSignal.aborted) {
          logger.warn('TAOR 工具因级联中止被跳过', {
            sessionId: ctx.sessionId,
            toolName: tc.name,
            toolCallId: tc.id,
          });
          results.push({
            toolCallId: tc.id,
            toolName: tc.name,
            error: 'Skipped: cascade abort triggered',
            failureKind: 'aborted',
          });
          continue;
        }

        const toolStartMs = Date.now();
        const argsPreview = (() => {
          try {
            const s = JSON.stringify(tc.arguments ?? {});
            return s.length > 120 ? `${s.slice(0, 120)}…` : s;
          } catch {
            return '[unserializable]';
          }
        })();
        logger.info('TAOR 工具执行开始', {
          sessionId: ctx.sessionId,
          toolName: tc.name,
          toolCallId: tc.id,
          argsPreview,
        });

        // v0.5: requiresUserInteraction 检测（对齐 ReActToolLoop act 遗漏 2）
        // 非流式路径：检测到交互工具时，发送 question chunk 并等待用户答案
        const toolObj = ctx.toolRegistry?.getTool(tc.name);
        const session = { id: ctx.sessionId, metadata: ctx.sessionMetadata };
        // U-02（2026-10-20）：无人值守下由 helper 注入答复并记审计 ⇒ 跳过挂起；普通路径不变
        // B7（2026-11-09，设计稿 §5-4）：demand 会话问询预算已用尽 ⇒ 同路代答（最多问 1 次）
        if (
          !getChatSupportPort().autoAnswerUnattended(toolObj, tc, session) &&
          toolObj?.requiresUserInteraction?.()
        ) {
          // 同轮多提问防护（对齐 ReActToolLoop）：Map 单槽不静默覆盖。
          // S4（2026-10-19）：判据处顺带清除过期条目 ⇒ 漏释放时 TTL 自愈，不永久死锁。
          if (
            hasActivePendingInteraction(ctx.pendingInteractions, ctx.sessionId)
          ) {
            logger.warn('taorAdapter:interaction_already_pending', {
              sessionId: ctx.sessionId,
              toolName: tc.name,
              toolCallId: tc.id,
            });
            results.push({
              toolCallId: tc.id,
              toolName: tc.name,
              error: '已有待处理交互，本次提问被拒绝',
            });
            continue;
          }

          const args = tc.arguments as Record<string, unknown>;
          const questionId = `q_${Date.now()}_${(tc.id || '').slice(0, 8)}`;
          // B7：demand 会话唯一的一次问询在此记账（此后的问询由上面的 helper 代答）
          getChatSupportPort().noteDemandAsk(session);
          const questionData: QuestionData = {
            questionId,
            question: String(args.question ?? ''),
            header: String(args.header ?? '用户确认'),
            options: (args.options as QuestionOption[]) ?? [],
            multiSelect: args.multiSelect === true,
            questionType:
              (args.questionType as QuestionData['questionType']) ?? 'choice',
          };

          // 注册 pendingInteraction
          let resolveAnswers!: (answers: string[]) => void;
          const answerPromise = new Promise<string[]>((res) => {
            resolveAnswers = res;
          });
          ctx.pendingInteractions?.set(
            ctx.sessionId,
            createPendingInteractionEntry({
              questionId,
              promise: answerPromise,
              resolve: resolveAnswers,
            })
          );

          // 发送 question chunk（通过 onStreamChunk 透传给前端）
          //
          // 2026-10-19（源码排查 D4/D5）：`try` 必须**覆盖 question 下发**——
          // 前端通道写入抛错时也要走到 `finally` 释放单槽（否则该会话交互能力永久死锁）。
          try {
            logger.info('taorAdapter:interaction_question_emitted', {
              sessionId: ctx.sessionId,
              toolCallId: tc.id,
              toolName: tc.name,
              questionId,
            });
            ctx.onStreamChunk?.({
              type: 'question',
              content: questionData.question,
              sessionId: ctx.sessionId,
              questionData,
            });

            // 等待用户答案（带超时兜底，默认 5 分钟）
            //
            // 2026-10-19（源码排查 S3）：统一走 `withDeadline` —— 定时器与 abort 监听器
            // 由单一实现回收（原先手写 race 的回收逻辑分散在此处，任何分支遗漏都会泄漏）。
            // 单槽 `pendingInteractions` 仍由下方 `finally` 释放（含 question 下发抛错路径）。
            const outcome = await withDeadline(answerPromise, {
              timeoutMs: PENDING_INTERACTION_TTL_MS,
              signal: combinedSignal,
            });

            if (outcome.kind === 'settled') {
              // 注入用户答案到工具参数
              (tc.arguments as Record<string, unknown>)._userAnswers =
                outcome.value;
              logger.info('taorAdapter:interaction_resolved', {
                sessionId: ctx.sessionId,
                questionId,
                answerCount: outcome.value.length,
              });
            } else {
              // 超时或中止：跳过工具执行
              const reason = outcome.kind === 'timeout' ? '超时' : '中止';
              logger.warn('taorAdapter:interaction_failed', {
                sessionId: ctx.sessionId,
                questionId,
                reason,
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: `用户交互${reason}，工具未执行`,
              });
              ctx.onToolCall?.('end', tc.name, tc.id, {
                ok: false,
                message: `用户交互${reason}`,
              });
              continue;
            }
          } finally {
            // 定时器 / abort 监听器已由 `withDeadline` 回收；
            // 这里只负责单槽：无论正常返回 / 提前 continue / 任一环节抛错都释放（防永久死锁）。
            ctx.pendingInteractions?.delete(ctx.sessionId);
          }
        }

        ctx.onProgress?.({
          stage: 'tool_executing',
          message: `正在执行 ${tc.name}...`,
          toolName: tc.name,
        });

        logger.debug('taorAdapter:onToolCall start', {
          toolName: tc.name,
          toolCallId: tc.id,
          onToolCallRegistered: !!ctx.onToolCall,
        });
        ctx.onToolCall?.('start', tc.name, tc.id, { args: tc.arguments });

        // 2026-12-25：顶层工具执行前语义耐久屏障（放在 try 外，失败向上抛阻断工具）
        await ctx.ensureDurabilityBarrier?.(
          ctx.sessionId,
          'before_tool_execution'
        );

        try {
          // P1-5: Promise.race 使工具执行可被 AbortSignal 中断
          // P3-12: coerce_tool_args 类型强制由 ToolExecutor.execute() 统一处理，TAORLoop 路径通过 executeTool 委托 ToolManager 间接覆盖
          const executePromise = ctx.executeTool(
            {
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
              sessionId: ctx.sessionId,
            },
            {
              useErrorHandler: true,
              visibleToolNames: ctx.toolDefinitions
                .map((t) => t.function?.name ?? '')
                .filter((n): n is string => n.length > 0),
            }
          );

          const toolResult = await Promise.race([executePromise, onAbort]);

          // 2026-11-07（方案 §13.3）：与流式主链同一口径 —— `tool_search` 命中后把 schema 补进
          // `ctx.toolDefinitions`（每轮请求都现读它）⇒ 同轮下一次请求即可直接调用该工具。
          // 无新增发现时零开销（先比已存在集合）。
          const discoveredAdded = expandToolDefinitionsWithDiscovered(
            ctx.toolDefinitions,
            ctx.sessionId,
            getToolRegistry()?.getToolSchemas() ?? []
          );
          if (discoveredAdded.length > 0) {
            logger.info('taorAdapter — tool_search 命中后补回工具定义', {
              sessionId: ctx.sessionId,
              added: discoveredAdded,
              total: ctx.toolDefinitions.length,
            });
          }

          // P1-5: 报告结果给 CascadeAbortManager — Bash/写错误触发级联中止
          // 2026-12-03：透传 `failureKind` —— 安全拦截/权限拒绝等"未执行"失败不得级联
          // （真机 `session_mx750bpp9ba2bf2918`：被安全门拒绝的 bash 让同批后续工具被跳过）
          const hasError = !!toolResult.error;
          cascadeManager.reportResult(
            tc.name,
            !hasError,
            toolResult.error,
            toolResult.failureKind
          );

          // 审批等待态判定（对齐 ReActToolLoop 遗漏 2）：审批等待工具返回
          // { result: { pendingApproval: true } }（error 为 undefined），不触发
          // onToolCall('end')——否则 CoreAPIImpl 误发 "✅ Tool completed"、前端
          // 聚合把审批中工具计入 completed++（显示 "2/3 完成"），与 pendingApproval 徽标矛盾。
          const isPendingApproval =
            (toolResult as { result?: { pendingApproval?: boolean } })?.result
              ?.pendingApproval === true;

          const resultDetail: ToolCallEventDetail = toolResult.error
            ? {
                ok: false,
                message: `失败: ${toolResult.error.slice(0, 200)}`,
              }
            : {
                ok: true,
                message: `成功: ${safeStringify(toolResult.result).slice(0, 200)}`,
                result: toolResult.result,
              };

          logger.debug('taorAdapter:onToolCall end', {
            toolName: tc.name,
            toolCallId: tc.id,
            status: toolResult.error ? 'failed' : 'success',
            message: resultDetail.message,
            pendingApproval: isPendingApproval,
            onToolCallRegistered: !!ctx.onToolCall,
          });
          if (!isPendingApproval) {
            ctx.onToolCall?.('end', tc.name, tc.id, resultDetail);
          }

          results.push({
            toolCallId: tc.id,
            toolName: tc.name,
            result: toolResult.result,
            error: toolResult.error,
            // LRO-D5（2026-10-26）：分类透传（权限拒绝/安全拦截/工具自身失败）
            failureKind: toolResult.failureKind,
            // P1-C（2026-12-06）：结构化标记（检索无匹配 / 目标不存在）随消息透传
            ...(toolResult.metadata ? { metadata: toolResult.metadata } : {}),
            // T-11 Phase B1：工具结果图片引用随消息透传（能力门在请求构建层）
            ...(toolResult.images?.length ? { images: toolResult.images } : {}),
          });

          // P4（2026-09-17）：非流式路径 todo 链路——工具结果含 _todoData 时产出
          // assistant/todo 事件（对齐流式路径 streamMessageFlow getPendingTodos 落盘）。
          // 此前非流式 sendMessage 的 TAORLoop 从不提取 todo → 前端 TaskCard 永不更新；
          // 事件是任务卡回放的唯一事实来源（deriveConversationBlocks），落盘即可回放。
          const todoData = getChatSupportPort().extractTodoData(toolResult);
          if (todoData) {
            try {
              const tailSeq = ctx.getStreamTailSeq
                ? await ctx.getStreamTailSeq(ctx.sessionId)
                : undefined;
              await ctx.appendStreamEvent?.(ctx.sessionId, {
                type: 'assistant/todo',
                seq: tailSeq === undefined ? 0 : tailSeq + 1,
                time: Date.now(),
                sessionId: ctx.sessionId,
                data: {
                  action: 'write',
                  taskCard: {
                    title: todoData.title,
                    status: todoData.phase,
                    ...(todoData.planId ? { planId: todoData.planId } : {}),
                    tasks: todoData.tasks.map((t) => ({
                      id: t.id,
                      name: t.name,
                      status: t.status,
                      dependsOn: t.dependsOn,
                      ...(t.result !== undefined ? { result: t.result } : {}),
                      ...(t.durationMs !== undefined
                        ? { durationMs: t.durationMs }
                        : {}),
                    })),
                  },
                },
              });
            } catch {
              // @ignore-catch — todo 事件落盘失败不阻断工具循环（CS03）
            }
          }
          logger.info('TAOR 工具执行完成', {
            sessionId: ctx.sessionId,
            toolName: tc.name,
            toolCallId: tc.id,
            durationMs: Date.now() - toolStartMs,
            ok: !toolResult.error,
            error: toolResult.error
              ? String(toolResult.error).slice(0, 200)
              : undefined,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);

          logger.error('TAOR 工具执行异常', {
            sessionId: ctx.sessionId,
            toolName: tc.name,
            toolCallId: tc.id,
            durationMs: Date.now() - toolStartMs,
            error: errMsg.slice(0, 300),
          });
          // P1-5: 异常也报告给 CascadeAbortManager
          if (err instanceof DOMException && err.name === 'AbortError') {
            // 已被 cascade 中止，不需要再次报告
          } else {
            cascadeManager.reportResult(tc.name, false, errMsg);
          }
          ctx.onToolCall?.('end', tc.name, tc.id, {
            ok: false,
            message: `错误: ${errMsg.slice(0, 200)}`,
          });
          results.push({
            toolCallId: tc.id,
            toolName: tc.name,
            error: errMsg,
          });
        }
      }

      return results;
    },

    // ── persistMessages：持久化消息（增量判重，见函数头 P0-2 说明） ──
    persistMessages: async (messages: ChatMessage[]) => {
      let skipped = 0;
      let persisted = 0;
      // 已落盘历史段整体跳过（非流式 TAOR 的 messages 含全部上下文）
      const historyWindow = findHistoryWindow(messages);
      for (let index = 0; index < messages.length; index++) {
        if (
          historyWindow &&
          index >= historyWindow.start &&
          index < historyWindow.end
        ) {
          skipped++;
          continue;
        }
        const msg = messages[index];
        const fp = fingerprintOf(msg);
        if (persistedFingerprints.has(fp)) {
          skipped++;
          continue;
        }
        if (msg.role === 'assistant') {
          // 2026-11-09：可见正文里的内联思考（`<think>`）不得作为 assistant 正文落盘 ——
          // 回放时等于给模型示范"上一轮只输出思考"（流式 / ReAct 路径本就先清洗）。
          const visible = getChatSupportPort()
            .stripThinkResponseTags(msg.content ?? '')
            .trim();
          const hasDeclarations = (msg.tool_calls?.length ?? 0) > 0;
          // 2026-11-09：**空正文 + tool_calls** 的声明也必须落盘 —— 否则其工具结果在历史里
          // 无主，回放时被 `MessageProjector` 剥离，模型实际看不到这些工具输出。
          if (!visible && !hasDeclarations) continue;
          // 2026-12-06：await —— 保证同一轮的 assistant 声明先于其 tool 结果落盘
          //（否则 tool_callSeqMap 尚未登记，tool/result.callSeq 会被填成自身 seq）。
          await ctx.persistMessage(
            ctx.sessionId,
            visible,
            'assistant',
            undefined,
            {
              // 2026-11-25：**统一落盘形状** —— TAOR 的 `msg.tool_calls` 是内部
              // `{id,name,arguments}`，原样写入会让同一会话的 `metadata.tool_calls`
              // 出现 OpenAI 形状/内部形状并存（续跑侧 `tc.function.arguments` 抛 TypeError）。
              ...(hasDeclarations
                ? {
                    tool_calls: toPersistedToolCallDeclarations(
                      msg.tool_calls ?? []
                    ),
                  }
                : {}),
            }
          );
          persistedFingerprints.add(fp);
          persisted++;
        } else if (msg.role === 'tool') {
          await ctx.persistMessage(
            ctx.sessionId,
            msg.content as string,
            'tool',
            (msg as { tool_call_id?: string }).tool_call_id,
            // 2026-12-01：失败归因随消息落盘（否则 TAOR 路径全部记 success）
            (msg as { metadata?: Record<string, unknown> }).metadata
          );
          persistedFingerprints.add(fp);
          persisted++;
        }
      }
      if (persisted > 0 || skipped > 0) {
        logger.info('TAOR persistMessages 增量持久化完成', {
          sessionId: ctx.sessionId,
          total: messages.length,
          persisted,
          skippedDuplicate: skipped,
        });
      }
    },

    // ── onStreamChunk：流式透传 ──
    onStreamChunk: (chunk: unknown) => {
      ctx.onStreamChunk?.(chunk);
    },

    // ── 事件写入通道（B-2 补发）：守卫拦截 tool/canceled 补发透传 ──
    appendStreamEvent: ctx.appendStreamEvent
      ? (sessionId, event) => ctx.appendStreamEvent!(sessionId, event)
      : undefined,
    getStreamTailSeq: ctx.getStreamTailSeq
      ? (sessionId) => ctx.getStreamTailSeq!(sessionId)
      : undefined,
    flushPendingPersists: ctx.flushPendingPersists
      ? () => ctx.flushPendingPersists!()
      : undefined,
    // P0-2（#1817 补线，2026-12-29）：模型主动压缩钩子透传（未注入 ⇒ 不启用）
    ...(ctx.maybeCompactModelRequested
      ? { maybeCompactModelRequested: ctx.maybeCompactModelRequested }
      : {}),
    readSessionEvents: ctx.readSessionEvents
      ? (sessionId) => ctx.readSessionEvents!(sessionId)
      : undefined,
    ensureDurabilityBarrier: ctx.ensureDurabilityBarrier
      ? (sessionId, boundary) =>
          ctx.ensureDurabilityBarrier!(sessionId, boundary)
      : undefined,

    // ── needsFollowUp：检查是否有待执行工具调用 ──
    needsFollowUp: (response: unknown) => {
      const r = response as { tool_calls?: Array<unknown> } | undefined;
      return !!(r?.tool_calls && r.tool_calls.length > 0);
    },
  });
}
