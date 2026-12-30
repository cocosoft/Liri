/**
 * SessionGateway 回收站与删除会话操作（P2 切片 22 / issue #1701 自 SessionGateway.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import { createSessionLifecycleEvent } from '../lifecycle/index.js';
import type { SessionLifecycleEventBus } from '../lifecycle/index.js';
import type { SessionStore } from '../SessionStore.js';
import type { TranscriptManager } from '../TranscriptManager.js';
import type { RemoteSessionManager } from '../remote/RemoteSessionManager.js';
import type { SessionsWebSocket } from '../websocket/SessionsWebSocket.js';
import type {
  UnifiedSessionStorage,
  TrashSessionEntry,
  RestoreTrashResult,
} from '../storage/UnifiedStorage.js';
import { getSessionGatewayKernelReadProvider } from './kernelRead.js';

const logger = getLogger('session:gateway');

export interface SessionRemovalHost {
  store(): Promise<UnifiedSessionStorage>;
  config: {
    kernelRead?: {
      deleteSession?: (sessionId: string) => Promise<void>;
    };
  };
  sessionStore: SessionStore | null;
  eventBus: SessionLifecycleEventBus | null;
  transcriptManager: TranscriptManager;
  remoteSessions: Map<string, RemoteSessionManager>;
  webSockets: Map<string, SessionsWebSocket>;
}

export async function listTrashSessionsFromGateway(
  host: SessionRemovalHost
): Promise<TrashSessionEntry[]> {
  const store = await host.store();
  return store.listTrashSessions ? await store.listTrashSessions() : [];
}

export async function restoreTrashSessionFromGateway(
  host: SessionRemovalHost,
  sessionId: string,
  trashId?: string
): Promise<RestoreTrashResult> {
  const store = await host.store();
  if (!store.restoreTrashSession) {
    return { ok: false, sessionId, reason: 'not_found' };
  }
  const result = await store.restoreTrashSession(sessionId, trashId);
  if (result.ok) {
    host.sessionStore?.invalidate(sessionId);
    host.eventBus?.emit(
      createSessionLifecycleEvent('session:created', sessionId, {
        sessionKey: sessionId,
        metadata: { restoredFromTrash: true },
      })
    );
  }
  return result;
}

export async function deleteSessionFromGateway(
  host: SessionRemovalHost,
  sessionId: string
): Promise<void> {
  const startedAt = Date.now();
  logger.debug('deleteSession:入口，新链存储', { sessionId });

  const store = await host.store();
  // #2693：优先走轻量 getMessageIds（流式只取 id），不再为删除/FTS 清理全量加载 messages.jsonl。
  // 不支持该能力的旧/内存存储回退原 getMessages（保留 skipMissingReconciliation 语义）。
  let messageIds: string[];
  let messageCount: number;
  if (typeof store.getMessageIds === 'function') {
    messageIds = await store.getMessageIds(sessionId);
    messageCount = messageIds.length;
  } else {
    const messages = await store.getMessages(sessionId, {
      skipMissingReconciliation: true,
    });
    messageIds = messages.map((m) => m.id);
    messageCount = messages.length;
  }
  logger.debug('deleteSession:已读取消息 ID（删除前）', {
    sessionId,
    messageCount,
    messageIds,
  });

  await store.deleteSession(sessionId);
  logger.debug('deleteSession:storage.deleteSession 完成', {
    sessionId,
    costMs: Date.now() - startedAt,
  });
  // 新内核承载会话的数据独立存放在内核根目录；必须一并删除，否则列表/读取会复活。
  const kernelDelete =
    host.config.kernelRead?.deleteSession ??
    getSessionGatewayKernelReadProvider()?.deleteSession;
  if (kernelDelete) {
    await kernelDelete(sessionId);
    logger.debug('deleteSession:内核会话数据已删除', { sessionId });
  }
  // M2：直写 storage 删除后失效 SessionStore 缓存对应 key
  host.sessionStore?.invalidate(sessionId);

  await host.transcriptManager.deleteTranscript(sessionId);
  logger.debug('deleteSession:transcript 已删除', {
    sessionId,
  });

  // BUG-3 修复：事件名统一为复数 messages:deleted（原单数 message:deleted 孤发无人消费），
  // 携带 messageIds 供 :456 监听器清理 FTS5 索引。
  host.eventBus?.emit(
    createSessionLifecycleEvent('messages:deleted', sessionId, {
      sessionKey: sessionId,
      metadata: { messageIds, messageCount },
    })
  );
  logger.debug('deleteSession:已 emit messages:deleted 事件', {
    sessionId,
    messageCount,
  });

  host.eventBus?.emit(
    createSessionLifecycleEvent('session:deleted', sessionId, {
      sessionKey: sessionId,
      metadata: { messageIds, messageCount },
    })
  );
  logger.debug('deleteSession:已 emit session:deleted 事件', {
    sessionId,
    messageCount,
  });

  const remoteSession = host.remoteSessions.get(sessionId);
  if (remoteSession) {
    remoteSession.disconnect();
    host.remoteSessions.delete(sessionId);
    logger.info('deleteSession:已断开远程会话连接', { sessionId });
  }

  const ws = host.webSockets.get(sessionId);
  if (ws) {
    ws.close();
    host.webSockets.delete(sessionId);
    logger.info('deleteSession:已关闭 WebSocket 订阅', { sessionId });
  }

  logger.info('deleteSession:完成', {
    sessionId,
    messageCount: messages.length,
    costMs: Date.now() - startedAt,
  });
}
