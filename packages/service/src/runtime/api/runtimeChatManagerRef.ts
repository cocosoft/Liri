/**
 * P38（2026-11-06）：消息读写路径对 **app 侧 `ChatManager`** 的最小结构契约。
 *
 * `messageMutation` / `sessionMessagesRead` 只需要 ChatManager 的两个能力：
 * 取会话网关（`getSessionGateway`）与按块改消息（`updateMessageBlocks`）。
 * 直接 `import type { ChatManager } from '@modules/chat'` 会让 `packages/service`
 * 依赖 **app 层模块**（lint:infra R8 判倒挂），故以结构类型收窄，
 * 真实 `ChatManager` 仍可结构赋值过来（方法参数按双变处理）。
 */
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage.js';
import type { ChatSession } from '@modules/session/types/session';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession.js';

/** 会话网关的最小结构（删除 / 更新 / 读取路径实际用到的方法） */
export interface RuntimeSessionGatewayRef {
  getSession(sessionId: string): Promise<UnifiedSession | null>;
  getMessages(
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<UnifiedMessage[]>;
  updateMessage?(
    sessionId: string,
    messageId: string,
    message: UnifiedMessage
  ): Promise<void>;
  foldMessageProjection?(sessionId: string): Promise<void>;
  updateSession(
    session: unknown,
    options?: { touch?: boolean }
  ): Promise<void>;
  deleteMessages(sessionId: string, messageIds: string[]): Promise<void>;
}

/** ChatManager 的最小结构（runtime 读写路径实际用到的成员） */
export interface RuntimeChatManagerRef {
  getSessionGateway(): RuntimeSessionGatewayRef | undefined;
  updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string
  ): Promise<void>;
  undoRoundsSince(
    sessionId: string,
    sinceRoundId: number,
    maxRound: number,
    roundIndex: Record<string, number>
  ): Promise<Array<{ roundId: number; success: boolean; error?: string }>>;
  /** 会话标题路径（`sessionTitling`）：内存会话集合 */
  getSessions(): ChatSession[];
  /** 会话事件写入（`sessionTitling` 追加 `session/title` 事件） */
  getStreamTailSeq(sessionId: string): Promise<number>;
  appendStreamEvent(sessionId: string, event: unknown): Promise<unknown>;
  /** LLM 客户端（`sessionTitling` 的标题生成回调；具体形状由调用方就近收窄） */
  getLLMClient(): unknown;
  /**
   * 会话是否正在流式执行（权威运行态，2027-01-01 #2852）。
   * `messageMutation` 的删除/回滚并发防护必须与此同源，不能依赖持久化 `metadata.isStreaming`。
   */
  isSessionStreaming?(sessionId: string): boolean;
}
