/**
 * manualCompaction — 手动「压缩会话」的单一入口（2026-12-04）。
 *
 * 背景：`POST /v1/sessions/:id/compact` 此前走 `ContextCompactor → CompactServiceImpl`，
 * 只生成摘要 artifact 并写入进程内 Map（`getSessionArtifacts` 全仓零消费方）⇒
 * 接口返回 `success:true` 并广播 `session:compacted`，但消息/投影/事件均无变化（静默空操作）。
 *
 * 本模块把手动入口接到与发送前 / 后台压缩**同一条管线**：
 * `compactionOrchestrator.compactSessionInBackground` + `commitCompactionToSession`
 * （事件 → 投影 → metadata），不新增任何压缩算法（CS01 归一化）。
 *
 * 语义：
 * - 尊重阈值：未达压缩阈值 / 已有压缩在跑 / CAS 守卫失败 / 提交失败 ⇒ `applied:false`；
 * - A-4：只有 `context/compaction` 事件写成功才允许改内存与投影（由 commit 回调保证）；
 * - 旧的 `ContextCompactor` / `SessionCompactionBridge` 仍保留（其它消费者未摘除，CD05）。
 */
import type { ChatMessage } from '@modules/ai';
import { compactionOrchestrator } from '@modules/context';
import { rollupSessionSummaryToLongTerm } from '@openliri/infra/memory';
import type { SessionGateway } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import type { Message } from '@modules/session/types/message';
import type { ChatSession } from '@modules/session/types/session';
import { getLogger } from '@openliri/infra/monitoring';
import {
  commitCompactionToSession,
  type CompactionCommitHost,
} from '../orchestrator/compactionCommit.js';
import { toUnifiedMessageForProjection } from '../manager/orchestratorHost.js';
import type { SessionMemoryManager } from './SessionMemoryManager.js';

const logger = getLogger('chat:manualCompaction');

/** 手动压缩结果（HTTP 层据此决定是否广播 `session:compacted`） */
export interface ManualCompactionResult {
  applied: boolean;
  reason?: 'no_session' | 'session_not_loaded' | 'no_effect';
}

export interface ManualCompactionDeps {
  /** 会话投影表（与宿主共享同一 Map 实例） */
  sessions: Map<string, ChatSession>;
  /** 提交端口：事件 / 投影 / metadata（与后台压缩同源） */
  commitHost: CompactionCommitHost;
  /** 可注入编排器（生产 = 全局单例；单测传假实现） */
  compactor?: Pick<typeof compactionOrchestrator, 'compactSessionInBackground'>;
}

/**
 * 对指定会话执行一次手动压缩。
 *
 * @returns `applied:true` = 已压缩且事件/投影已提交；`false` = 未产生任何变更（如实）
 */
export async function runManualCompaction(
  deps: ManualCompactionDeps,
  sessionId: string
): Promise<ManualCompactionResult> {
  const session = deps.sessions.get(sessionId);
  if (!session) {
    logger.warn('compaction:manual_session_not_loaded — 会话未装载，跳过', {
      sessionId,
    });
    return { applied: false, reason: 'session_not_loaded' };
  }

  const compactor = deps.compactor ?? compactionOrchestrator;
  const model = String(
    (session.metadata as { model?: string } | undefined)?.model ?? ''
  );

  const applied = await compactor.compactSessionInBackground(
    () => session.messages as unknown as ChatMessage[],
    (messages) => {
      session.messages = messages as unknown as ChatSession['messages'];
    },
    { model, sessionId },
    {
      commit: async (beforeMessages, afterMessages, summaryEnvelope) => {
        const { committed } = await commitCompactionToSession({
          host: deps.commitHost,
          session,
          beforeMessages,
          afterMessages,
          summaryEnvelope,
        });
        return committed;
      },
    }
  );

  logger.info('compaction:manual_done — 手动压缩结束', { sessionId, applied });
  return applied ? { applied: true } : { applied: false, reason: 'no_effect' };
}

/**
 * ChatManager 上构建手动压缩所需的宿主面（结构接口，调用点单点断言 —— 与 issue #8 外移同型）。
 */
export interface ManualCompactionHost {
  _chatSessions: Map<string, ChatSession>;
  _currentSessionId: string | null;
  _memoryManager: SessionMemoryManager | null;
  getSessionGateway(): SessionGateway;
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  persistSessionMetadata(session: ChatSession): Promise<void>;
}

/**
 * 从 ChatManager 宿主执行手动压缩。
 *
 * 宿主只保留一行委托（`ChatManager.ts` 已触达 2000 行上限），装配细节收敛在本模块。
 */
export async function runManualCompactionForHost(
  host: ManualCompactionHost,
  sessionId?: string
): Promise<ManualCompactionResult> {
  const targetId = sessionId ?? host._currentSessionId;
  if (!targetId) return { applied: false, reason: 'no_session' };
  return runManualCompaction(
    {
      sessions: host._chatSessions,
      commitHost: {
        appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
        replaceSessionMessages: (sid, messages) =>
          host.getSessionGateway().replaceMessages(
            sid,
            messages.map((m) =>
              toUnifiedMessageForProjection(sid, m as Message)
            )
          ),
        persistSessionMetadata: (session) =>
          host.persistSessionMetadata(session),
        memoryManager: host._memoryManager,
        rollupSessionSummaryToLongTerm: (input) =>
          rollupSessionSummaryToLongTerm(input),
      },
    },
    targetId
  );
}
