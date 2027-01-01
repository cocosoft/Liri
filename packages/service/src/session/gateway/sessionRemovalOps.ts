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
      trashSession?: (sessionId: string) => Promise<void>;
      restoreTrashSession?: (
        sessionId: string,
        trashId?: string
      ) => Promise<boolean>;
      listTrashSessions?: () => Promise<TrashSessionEntry[]>;
    };
  };
  sessionStore: SessionStore | null;
  eventBus: SessionLifecycleEventBus | null;
  transcriptManager: TranscriptManager;
  remoteSessions: Map<string, RemoteSessionManager>;
  webSockets: Map<string, SessionsWebSocket>;
}

function resolveGatewayKernelRead(host: SessionRemovalHost) {
  return (
    host.config.kernelRead ?? getSessionGatewayKernelReadProvider() ?? null
  );
}

export async function listTrashSessionsFromGateway(
  host: SessionRemovalHost
): Promise<TrashSessionEntry[]> {
  const store = await host.store();
  const legacy = store.listTrashSessions ? await store.listTrashSessions() : [];
  const kernelRead = resolveGatewayKernelRead(host);
  let kernel: TrashSessionEntry[] = [];
  if (kernelRead?.listTrashSessions) {
    try {
      kernel = await kernelRead.listTrashSessions();
    } catch (error) {
      logger.warn('listTrashSessions:内核回收站读取失败（仅返回旧链条目）', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const byTrashId = new Map<string, TrashSessionEntry>();
  for (const item of [...legacy, ...kernel]) {
    if (!byTrashId.has(item.trashId)) byTrashId.set(item.trashId, item);
  }
  return [...byTrashId.values()].sort((a, b) => b.deletedAt - a.deletedAt);
}

export async function restoreTrashSessionFromGateway(
  host: SessionRemovalHost,
  sessionId: string,
  trashId?: string
): Promise<RestoreTrashResult> {
  const store = await host.store();
  const kernelRead = resolveGatewayKernelRead(host);
  const kernelRestore = kernelRead?.restoreTrashSession;
  const result: RestoreTrashResult = store.restoreTrashSession
    ? await store.restoreTrashSession(sessionId, trashId)
    : { ok: false, sessionId, reason: 'not_found' };
  if (result.ok) {
    // #2895：内核数据同样软删进回收站；恢复旧链后同步恢复内核目录，失败则回滚旧链恢复
    if (kernelRestore) {
      try {
        await kernelRestore(sessionId, trashId);
      } catch (error) {
        try {
          await store.deleteSession(sessionId);
        } catch (rollbackError) {
          logger.error('restoreTrashSession:内核恢复失败且旧链回滚失败', {
            sessionId,
            rollbackError,
          });
        }
        throw error;
      }
    }
    host.sessionStore?.invalidate(sessionId);
    host.eventBus?.emit(
      createSessionLifecycleEvent('session:created', sessionId, {
        sessionKey: sessionId,
        metadata: { restoredFromTrash: true },
      })
    );
    return result;
  }
  // #2917：legacy not_found（或内核 trashId 不匹配 legacy 形状的 invalid）时回退内核回收站；
  // legacy already_exists 保持不覆盖内核。
  if (
    !result.ok &&
    result.reason !== 'already_exists' &&
    kernelRestore
  ) {
    const restored = await kernelRestore(sessionId, trashId);
    if (restored) {
      host.sessionStore?.invalidate(sessionId);
      host.eventBus?.emit(
        createSessionLifecycleEvent('session:created', sessionId, {
          sessionKey: sessionId,
          metadata: { restoredFromTrash: true, kernelOnly: true },
        })
      );
      return { ok: true, sessionId };
    }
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
  // #2895：内核承载会话的数据独立存放在内核根目录；用户删除优先移入内核回收站，
  // 否则恢复 legacy 后内核数据已被物理删除，会静默退化为 legacy 并永久丢数据。
  const kernelTrash =
    host.config.kernelRead?.trashSession ??
    getSessionGatewayKernelReadProvider()?.trashSession;
  if (kernelTrash) {
    await kernelTrash(sessionId);
    logger.debug('deleteSession:内核会话数据已移入回收站', { sessionId });
  } else {
    const kernelDelete =
      host.config.kernelRead?.deleteSession ??
      getSessionGatewayKernelReadProvider()?.deleteSession;
    if (kernelDelete) {
      await kernelDelete(sessionId);
      logger.debug('deleteSession:内核会话数据已删除', { sessionId });
    }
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
    messageCount,
    costMs: Date.now() - startedAt,
  });
}
