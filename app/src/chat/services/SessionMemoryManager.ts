// MIT License
// Copyright (c) 2026 190615273@qq.com

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import type { ToolAwareClient } from '@modules/ai';
import type { ChatSession } from '@modules/session/types/session.js';
import type { SessionAccessFacade } from './SessionAccessFacade';

const logger = getLogger('chat:memoryManager');

/**
 * Session Memory 管理器
 * 提取自 ChatManager._accumulateSessionMemory（L6954-L7064）
 *
 * 职责：累计每轮对话数据（token、工具调用），达到阈值时触发 LLM 提炼
 * 提炼结果写入 memory.md，供后续对话上下文注入
 */
export class SessionMemoryManager {
  /**
   * @param getLlmClient **惰性读取** LLM 客户端（2026-12-03）。
   *
   * 真机 `session_mx750bpp9ba2bf2918`：`wireChatFacades` 在 ChatManager 构造期装配本类，
   * 而 `setLLMClient()` 在之后才被调用 ⇒ 构造期捕获的是 `undefined`，记忆提炼永远走
   * 「无 LLM」降级分支（只会把用户原话追加进 memory.md）。改为运行时读取。
   */
  constructor(
    private sessionAccess: SessionAccessFacade,
    private getLlmClient: () => ToolAwareClient | undefined,
    private chatSessions: Map<string, ChatSession>
  ) {}

  /**
   * 累计本轮对话数据，达到阈值时触发 LLM 提炼
   */
  accumulate(
    sessionId: string,
    userMessage: string,
    assistantResponse: string,
    tokens: number,
    toolCalls: number
  ): void {
    // A1 临时对话：temporary 会话不参与记忆提炼/索引（完整隐身）
    if (this.chatSessions.get(sessionId)?.metadata?.temporary === true) {
      return;
    }
    const otel = getOTelTracing();
    const span = otel.startSpan('chat:sessionMemory:accumulate', {
      'session.id': sessionId,
      'memory.tokens': tokens,
      'memory.toolCalls': toolCalls,
    });
    try {
      const mm = this.sessionAccess.getMemoryManager();
      let memory = mm.loadMemory(sessionId);
      if (memory.items.length === 0) {
        mm.initMemory(sessionId);
      }

      const input = {
        userMessage,
        assistantResponse,
        tokens,
        toolCalls,
      };
      const result = mm.accumulateTurn(memory, input);

      if (result.shouldTrigger) {
        // fire-and-forget: LLM 智能提炼 → memory.md
        const llmClient = this.getLlmClient();
        const session = this.chatSessions.get(sessionId);
        if (llmClient && session) {
          setImmediate(async () => {
            try {
              // 构建最近对话文本
              const recentMsgs = (session.messages || []).slice(-10);
              const conversationText = recentMsgs
                .map(
                  (m: { role: string; content: unknown }) =>
                    `[${m.role}]: ${typeof m.content === 'string' ? m.content.slice(0, 500) : ''}`
                )
                .join('\n');

              const existingMemory =
                mm.readRawMemory(sessionId) ||
                this.sessionAccess
                  .getMemoryTemplate()
                  .replace('{{lastExtraction}}', new Date().toISOString());

              // LLM 提炼
              const extractor = this.sessionAccess.createMemoryExtractor({
                sendMessage: (msgs) =>
                  llmClient
                    .sendMessage(msgs as any)
                    .then((r: { content: unknown }) => r.content as string),
              });
              const memoryContent = await extractor.extract(
                conversationText,
                existingMemory
              );

              mm.writeRawMemory(sessionId, memoryContent);
              logger.info('Session Memory LLM 提炼完成', { sessionId });
            } catch (err) {
              logger.warn('Session Memory LLM 提炼失败', {
                sessionId,
                error: String(err),
              });
              // 降级：简单追加用户消息摘要
              try {
                mm.appendToMemory(result.memory, [
                  {
                    type: 'discussion' as const,
                    content: userMessage.slice(0, 200),
                  },
                ]);
              } catch (err) {
                // 降级也失败，放弃
                handleError(err, {
                  module: 'chat:manager',
                  action: 'fallback_summarize',
                });
              }
            }
          });
        } else {
          // 无 LLM 可用：简单降级
          setImmediate(() => {
            try {
              mm.appendToMemory(result.memory, [
                {
                  type: 'discussion' as const,
                  content: userMessage.slice(0, 200),
                },
              ]);
            } catch (err) {
              /* 忽略 */
              logger.debug(
                'Memory append skipped (discussion fallback failed)',
                {
                  sessionId,
                  error: err instanceof Error ? err.message : String(err),
                }
              );
            }
          });
        }
      } else {
        // 2026-12-03：未达阈值也落盘累计进度 —— 否则下一轮 `loadMemory` 从模板重新读到 0，
        // 阈值实际退化成「单轮达标」，长会话永远不触发记忆提炼
        // （真机 `session_mx750bpp9ba2bf2918`：7 轮 / 170+ 请求后 memory.md 仍为空模板）。
        mm.saveProgress(result.memory);
      }
    } catch (err) {
      // 记忆系统失败不影响主流程
      logger.debug('Session Memory accumulation skipped', {
        sessionId,
        error: String(err),
      });
    } finally {
      try {
        otel.endSpan(span);
      } catch {
        /* span 可能已结束 */
      }
    }
  }

  /**
   * D 阶段（2026-09-02）：会话摘要上卷——将压缩摘要写入会话记忆（memory.md，
   * 作为 `session_summary` 记忆项）。上卷后同一会话后续轮次/`searchMemory` 可复用
   * 该摘要（既有记忆注入/检索体系内闭环）。失败不阻断主流程（CS03）。
   *
   * 跨会话长期记忆/知识库：属独立记忆体系（memdir/MemoryStore/memory_search），
   * 此处提供确定性落点；跨体系上卷由对应适配器后续接驳（见方案 v4 §14 D 行）。
   */
  rollupSummary(sessionId: string, summary: string, keywords?: string[]): void {
    if (!sessionId || !summary) return;
    try {
      const mm = this.sessionAccess.getMemoryManager();
      const memory = mm.loadMemory(sessionId);
      if (memory.items.length === 0) {
        mm.initMemory(sessionId);
      }
      const content =
        `【会话阶段摘要】${summary.slice(0, 1000)}` +
        (keywords && keywords.length > 0
          ? `（关键词：${keywords.join('、')}）`
          : '');
      mm.appendToMemory(memory, [
        { type: 'session_summary' as const, content },
      ]);
      logger.info('chat:memory 会话摘要已上卷至会话记忆', {
        sessionId,
        keywords: keywords?.length ?? 0,
      });
    } catch (err) {
      logger.warn('chat:memory 会话摘要上卷失败（不影响主流程）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
