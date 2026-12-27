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
 * 构建会话记忆提炼用的对话文本（2026-12-09）。
 *
 * 真机 `session_mxfjn8dbc7d45a8931`：工具型长轮结束后，`session.messages.slice(-10)`
 * 几乎全是工具结果 ⇒ 当前用户问题与助手结论被挤出窗口，`memory.md` 的摘要只覆盖了
 * 更早一轮。这里：
 * - 只取 user / assistant 文本消息（排除 tool / status / 系统消息）；
 * - 历史保留最近 8 条（单条截断 500 字）；
 * - **始终追加本轮 user / assistant**（若历史尾部已是同一内容则不重复），
 *   保证提炼至少能看到当前轮。
 *
 * 导出仅供单测（纯函数，无副作用）。
 */
export function buildMemoryConversationText(
  messages: readonly { role: string; content: unknown }[],
  userMessage: string,
  assistantResponse: string
): string {
  const format = (role: string, content: unknown, limit = 500): string =>
    `[${role}]: ${typeof content === 'string' ? content.slice(0, limit) : ''}`;

  const history = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-8)
    .map((m) => format(m.role, m.content));

  const currentUser = format('user', userMessage);
  const currentAssistant = format('assistant', assistantResponse, 1500);
  // 去重比较必须与历史条目同一截断口径（500）：否则 >500 字回复的比较永不相等，
  // 当前轮会以「截断版 + 完整版」重复出现两次（Kimi 复查 #6）。
  const currentAssistantForCompare = format('assistant', assistantResponse);
  if (history[history.length - 1] === currentAssistantForCompare) history.pop();
  if (history[history.length - 1] === currentUser) history.pop();

  return [...history, currentUser, currentAssistant].join('\n');
}

/**
 * B19 / P1-2：清洗待写入 `memory.md` 的会话摘要。
 * - 剥离 `<system-info>…</system-info>` 模板块（含残留标签）；
 * - 移除重复的 `[Previous conversation summary]` 包装头；
 * - 去空行/相邻重复行并截断到上限；清洗后为空 ⇒ 调用方应跳过上卷。
 */
export function cleanSummaryForMemory(raw: string, maxLen = 1000): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n/g, '\n');
  // 先整块剥离历史压缩模板，避免留下模板正文
  text = text.replace(/<system-info>[\s\S]*?<\/system-info>/gi, '\n');
  // 未闭合/残留标签
  text = text.replace(/<\/?system-info[^>]*>/gi, '\n');
  // 重复摘要包装头
  text = text.replace(/\[Previous conversation summary\]/gi, '\n');
  // 单行分隔符清理
  text = text.replace(/^\s*-{3,}\s*$/gm, '\n');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const deduped: string[] = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line);
  }
  return deduped.join('\n').trim().slice(0, maxLen).trim();
}

/**
 * Session Memory 管理器
 * 提取自 ChatManager._accumulateSessionMemory（L6954-L7064）
 *
 * 职责：累计每轮对话数据（token、工具调用），达到阈值时触发 LLM 提炼
 * 提炼结果写入 memory.md，供后续对话上下文注入
 */
export class SessionMemoryManager {
  /**
   * 每会话提取单飞锁（GitHub #96）：同一会话已有提炼/降级追加在途时不再启动新的。
   * 触发时同步加锁、异步回调 finally 解锁，锁只覆盖当前进程内的提取生命周期。
   */
  private extractingSessions = new Set<string>();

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
    const span = otel.startSpanSafe('chat:sessionMemory:accumulate', {
      'session.id': sessionId,
      'memory.tokens': tokens,
      'memory.toolCalls': toolCalls,
    });
    try {
      const mm = this.sessionAccess.getMemoryManager();
      // GitHub #96：读取/解析失败时跳过本轮，不用空记忆覆盖损坏的 memory.md。
      const loaded = mm.tryLoadMemory(sessionId);
      if (!loaded.ok) {
        logger.warn('Session Memory 读取失败，跳过本轮累计', { sessionId });
        return;
      }
      const memory = loaded.memory;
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

      // GitHub #96：每会话单飞。已有提取在途时只累计进度、不再启动新的提取。
      const launchExtraction =
        result.shouldTrigger && !this.extractingSessions.has(sessionId);
      if (launchExtraction) {
        // 触发点即消费累计进度（保留 lastPromptTokens 基线）：避免提取在途期间
        // 后续轮次立即重复达到阈值；这些轮次只累计触发后的新增量。
        result.memory.processedTokens = 0;
        result.memory.processedToolCalls = 0;
      }

      // 2026-12-03：**无论是否触发**都先落盘累计进度（含 lastPromptTokens 基线）——
      // 触发分支的 `writeRawMemory` 依赖落盘基线来保持「新增量」口径；未触发分支避免
      // 下一轮 `loadMemory` 从模板重新读到 0（阈值退化成「单轮达标」）。
      mm.saveProgress(result.memory);

      if (!launchExtraction) return;

      const llmClient = this.getLlmClient();
      const session = this.chatSessions.get(sessionId);
      this.extractingSessions.add(sessionId);

      if (llmClient && session) {
        // fire-and-forget: LLM 智能提炼 → memory.md
        setImmediate(async () => {
          try {
            // 2026-12-09：只取 user/assistant 文本并强制包含当前轮 —— 工具型长轮
            // 的尾部几乎全是工具结果，直接 slice(-10) 会把当前问题/结论挤出窗口。
            const conversationText = buildMemoryConversationText(
              session.messages || [],
              userMessage,
              assistantResponse
            );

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

            // 保留提取在途期间新累计的进度（触发点已消费触发时的进度）。
            mm.writeRawMemory(sessionId, memoryContent, {
              preserveProgress: true,
            });
            logger.info('Session Memory LLM 提炼完成', { sessionId });
          } catch (err) {
            logger.warn('Session Memory LLM 提炼失败', {
              sessionId,
              error: String(err),
            });
            // 降级：简单追加用户消息摘要（resetProgress=false，不丢失在途进度）
            try {
              mm.appendToMemory(
                result.memory,
                [
                  {
                    type: 'discussion' as const,
                    content: userMessage.slice(0, 200),
                  },
                ],
                { resetProgress: false }
              );
            } catch (fallbackErr) {
              // 降级也失败，放弃
              handleError(fallbackErr, {
                module: 'chat:manager',
                action: 'fallback_summarize',
              });
            }
          } finally {
            this.extractingSessions.delete(sessionId);
          }
        });
      } else {
        // 无 LLM 可用：简单降级（同样单飞 + 保留在途进度）
        setImmediate(() => {
          try {
            mm.appendToMemory(
              result.memory,
              [
                {
                  type: 'discussion' as const,
                  content: userMessage.slice(0, 200),
                },
              ],
              { resetProgress: false }
            );
          } catch (err) {
            /* 忽略 */
            logger.debug('Memory append skipped (discussion fallback failed)', {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            this.extractingSessions.delete(sessionId);
          }
        });
      }
    } catch (err) {
      // 记忆系统失败不影响主流程
      logger.debug('Session Memory accumulation skipped', {
        sessionId,
        error: String(err),
      });
    } finally {
      try {
        otel.endSpanSafe(span);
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
      const cleaned = cleanSummaryForMemory(summary);
      if (!cleaned) {
        logger.warn('chat:memory 会话摘要清洗后为空，跳过上卷', { sessionId });
        return;
      }
      const mm = this.sessionAccess.getMemoryManager();
      // GitHub #96：读取失败时跳过上卷，不用空记忆覆盖损坏的 memory.md。
      const loaded = mm.tryLoadMemory(sessionId);
      if (!loaded.ok) {
        logger.warn('chat:memory 读取会话记忆失败，跳过摘要上卷', {
          sessionId,
        });
        return;
      }
      const memory = loaded.memory;
      if (memory.items.length === 0) {
        mm.initMemory(sessionId);
      }
      const content =
        `【会话阶段摘要】${cleaned}` +
        (keywords && keywords.length > 0
          ? `（关键词：${keywords.join('、')}）`
          : '');
      // B19/P2-6：上卷不是提炼完成，不得清零累计计数头
      mm.appendToMemory(
        memory,
        [{ type: 'session_summary' as const, content }],
        { resetProgress: false }
      );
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
