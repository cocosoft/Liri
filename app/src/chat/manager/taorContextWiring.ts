// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * taorContextWiring — `_buildTAORContext` 的端口装配外移（issue #17 · D9，2026-10-29）
 *
 * 迁出来源：`ChatManager._buildTAORContext` 的方法体（原 1341–1379，约 38 行）。
 *
 * 该方法的**全部内容就是端口字面量**（12 个转发），因此与 `orchestratorHost` 同一手法：
 * 宿主以 `asWiringHost` 单点断言传入，并由 `assertHostSurface` + 键表做**装配期 fail-fast**
 * （issue #16 契约守卫；私有成员改名 ⇒ 构造期立即抛错，而非运行时 undefined）。
 */

import type { ChatManagerTAORContext } from '@modules/query';
import {
  estimateMessagesTokens,
  type ChatMessage,
  type ToolAwareClient,
  type ToolDefinition,
} from '@modules/ai';
import type { ToolCall, ToolResult } from '@modules/session/types/tool';
import type { SessionGateway } from '@modules/session';
import type { ChatSession } from '@modules/session/types/session';
import { rollupSessionSummaryToLongTerm } from '@openliri/infra/memory';
import type { SessionMemoryManager } from '../services/SessionMemoryManager.js';
import { runModelRequestedCompaction } from '../modelRequestedCompaction.js';
import { toUnifiedMessageForProjection } from './unifiedMessageProjection.js';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message';
import type { LiriEvent } from '@modules/session/types/events';
import type { ToolRegistry } from '@modules/tools';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import type { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';
import type { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import type { MessageService } from '../services/MessageService.js';
// P2（2026-12-06）：计划步骤消息归属（读取当前正在执行的 plan/step）
import { taskOrchestrator } from '@modules/tasks';
import { buildTAORContext } from './taorContext';
import type { ChatMessagePersistence } from './messagePersistence';
import {
  asWiringHost,
  assertHostSurface,
  type AssertNever,
} from './wiringHostGuard';

export interface TaorContextWiringHost {
  sessionLifecycle: SessionLifecycleManager;
  toolRegistry: ToolRegistry | null;
  _pendingInteractions: SessionScopedRegistry<PendingInteractionEntry>;
  /** 2026-12-29（P0-2 / #1817 补线）：模型主动压缩所需的宿主面 */
  _chatSessions: Map<string, ChatSession>;
  sessionGateway: SessionGateway;
  _memoryManager: SessionMemoryManager | null;
  persistSessionMetadata(session: ChatSession): Promise<void>;
  getClientForModel(model?: string): ToolAwareClient;
  executeTool(
    toolCall: ToolCall,
    opts?: {
      useErrorHandler?: boolean;
      onProgress?: (progress: {
        toolUseID: string;
        data: Record<string, unknown>;
      }) => void;
    }
  ): Promise<ToolResult>;
  messageService: MessageService;
  /** S3 消息持久化（#18 薄委托收敛：端口直连子模块） */
  _msgPersist: ChatMessagePersistence;
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  flushPendingPersists(): Promise<void>;
  readSessionEvents(
    sessionId: string,
    query?: { limit?: number; fromSeq?: number; types?: string[] }
  ): Promise<LiriEvent[]>;
  ensureDurabilityBarrier(sessionId: string, boundary: string): Promise<void>;
  /** B20 P2-2：TAOR 工具轮用量走主链记账入口（含会话 totalTokens 回写） */
  recordChatResponseUsage(
    sessionId: string,
    usage: Record<string, number> | null | undefined,
    requestId?: number,
    model?: string
  ): void;
}

const TAOR_CONTEXT_HOST_KEYS = [
  'sessionLifecycle',
  'toolRegistry',
  '_pendingInteractions',
  '_chatSessions',
  'sessionGateway',
  '_memoryManager',
  'persistSessionMetadata',
  'getClientForModel',
  'executeTool',
  'messageService',
  '_msgPersist',
  'appendStreamEvent',
  'flushPendingPersists',
  'readSessionEvents',
  'ensureDurabilityBarrier',
  'recordChatResponseUsage',
] as const;

/** 编译期全量覆盖检查（接口加成员而键表漏登记 ⇒ `tsc` 报错） */
export type TaorContextHostKeysExhaustive = AssertNever<
  Exclude<keyof TaorContextWiringHost, (typeof TAOR_CONTEXT_HOST_KEYS)[number]>
>;

/**
 * 构建 TAORLoopDeps 上下文（宿主断言 + 契约守卫 + 端口转发）。
 */
export function buildTAORContextFor(
  rawHost: object,
  sessionId: string,
  toolDefinitions: ToolDefinition[],
  options?: SendMessageOptions
): ChatManagerTAORContext {
  const host = asWiringHost<TaorContextWiringHost>(rawHost);
  assertHostSurface(host, TAOR_CONTEXT_HOST_KEYS, 'buildTAORContextFor');
  return buildTAORContext(sessionId, toolDefinitions, options, {
    // 2026-10-23（`/effort` 第二步）：会话元数据 → 本轮 thinking（同步只读，含归属校验）
    getSessionMetadata: (id) => host.sessionLifecycle.getSessionMetadata(id),
    // 2026-12-03：已落盘消息 → TAOR 判重指纹（防非流式轮次重复落盘历史）
    getExistingMessages: (id) => {
      try {
        return host.sessionLifecycle.getSessionMessages(id);
      } catch {
        // @ignore-catch — 读取失败按"无历史"处理（仅降低判重精度，不阻断本轮）
        return [];
      }
    },
    getToolInteraction: (name) => {
      const tool = host.toolRegistry?.getTool(name);
      if (!tool) return undefined;
      return {
        requiresUserInteraction: () =>
          typeof (tool as { requiresUserInteraction?: () => boolean })
            .requiresUserInteraction === 'function'
            ? (
                tool as { requiresUserInteraction: () => boolean }
              ).requiresUserInteraction()
            : false,
      };
    },
    pendingInteractions: host._pendingInteractions,
    getClientForModel: (model) => host.getClientForModel(model),
    executeTool: (toolCall, opts) => host.executeTool(toolCall, opts),
    createToolResultMessage: (toolResult, opts) =>
      host.messageService.createToolResultMessage(toolResult, opts),
    createAssistantMessage: (content, opts) =>
      host.messageService.createAssistantMessage(content, opts),
    // 2026-12-06：返回 Promise（TAOR 落盘需按"声明先于结果"的顺序 await）
    addAndPersistMessage: (sid, message) =>
      host._msgPersist.addAndPersistMessage(sid, message),
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    flushPendingPersists: () => host.flushPendingPersists(),
    // #2871：legacy 读取硬夹 10000 条，改为按 context/steering 分页读全，避免长会话丢弃尾部 queued 输入
    readSessionEvents: async (sid) => {
      const all: Awaited<ReturnType<typeof host.readSessionEvents>> = [];
      let fromSeq = 1;
      for (let page = 0; page < 1000; page += 1) {
        const batch = await host.readSessionEvents(sid, {
          fromSeq,
          types: ['context/steering'],
          limit: 10000,
        });
        if (batch.length === 0) break;
        all.push(...batch);
        const lastSeq = batch[batch.length - 1]?.seq;
        if (batch.length < 10000 || !lastSeq || lastSeq < fromSeq) break;
        fromSeq = lastSeq + 1;
      }
      return all;
    },
    ensureDurabilityBarrier: (sid, boundary) =>
      host.ensureDurabilityBarrier(sid, boundary),
    // B20 P2-2：TAOR 工具轮用量会话累计与主链同源
    recordChatResponseUsage: (sid, usage, requestId, model) =>
      host.recordChatResponseUsage(sid, usage, requestId, model),
    // P2（2026-12-06）：计划步骤的 assistant/tool 消息带 planId/stepId/isTaskMessage
    getRunningStep: (id) => taskOrchestrator.getRunningStepForSession(id),
    // P0-2（#1817 补线，2026-12-29）：模型主动请求的受控压缩（复用 ReAct 同一实现）
    maybeRunModelRequestedCompaction: async (messages) => {
      const session = host._chatSessions.get(sessionId);
      if (!session) return null;
      const applied = await runModelRequestedCompaction({
        sessionId,
        session,
        model: options?.model,
        estimateMessagesTokens: (current) =>
          estimateMessagesTokens(
            current as unknown as Parameters<typeof estimateMessagesTokens>[0]
          ),
        compactionCommitHost: {
          appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
          replaceSessionMessages: (sid, records) =>
            host.sessionGateway.replaceMessages(
              sid,
              records.map((m) =>
                toUnifiedMessageForProjection(sid, m as Message)
              )
            ),
          persistSessionMetadata: (target) =>
            host.persistSessionMetadata(target),
          memoryManager: host._memoryManager,
          rollupSessionSummaryToLongTerm: (input) =>
            rollupSessionSummaryToLongTerm(input),
        },
        appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
        flushPendingPersists: () => host.flushPendingPersists(),
      });
      if (!applied) return null;
      // 调用方（TAORLoop）用返回的消息替换循环上下文；messages 入参即当前循环消息，
      // 压缩以 session.messages 为准（flush 后已含最新工具结果）。
      void messages;
      return session.messages as unknown as ChatMessage[];
    },
  });
}
