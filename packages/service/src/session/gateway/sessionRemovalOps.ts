/**
 * SessionGateway 回收站与删除会话操作（v0.5.0 kernel-only）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { createSessionLifecycleEvent } from '../lifecycle/index.js';
import type { SessionLifecycleEventBus } from '../lifecycle/index.js';
import type { SessionStore } from '../SessionStore.js';
import type { RemoteSessionManager } from '../remote/RemoteSessionManager.js';
import type { SessionsWebSocket } from '../websocket/SessionsWebSocket.js';
import type {
  TrashSessionEntry,
  RestoreTrashResult,
} from '../storage/UnifiedStorage.js';
import { getSessionGatewayKernelReadProvider } from './kernelRead.js';

const logger = getLogger('session:gateway');

export interface SessionRemovalHost {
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
  const kernelRead = resolveGatewayKernelRead(host);
  if (!kernelRead?.listTrashSessions) return [];
  try {
    const entries = await kernelRead.listTrashSessions();
    return [...entries].sort((a, b) => b.deletedAt - a.deletedAt);
  } catch (error) {
    logger.warn('listTrashSessions:内核回收站读取失败', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

export async function restoreTrashSessionFromGateway(
  host: SessionRemovalHost,
  sessionId: string,
  trashId?: string
): Promise<RestoreTrashResult> {
  const kernelRead = resolveGatewayKernelRead(host);
  const kernelRestore = kernelRead?.restoreTrashSession;
  if (!kernelRestore) {
    return { ok: false, sessionId, reason: 'not_found' };
  }
  const restored = await kernelRestore(sessionId, trashId);
  if (!restored) {
    return { ok: false, sessionId, reason: 'not_found' };
  }
  host.sessionStore?.invalidate(sessionId);
  host.eventBus?.emit(
    createSessionLifecycleEvent('session:created', sessionId, {
      sessionKey: sessionId,
      metadata: { restoredFromTrash: true },
    })
  );
  return { ok: true, sessionId };
}

export async function deleteSessionFromGateway(
  host: SessionRemovalHost,
  sessionId: string
): Promise<void> {
  const startedAt = Date.now();
  const kernelRead = resolveGatewayKernelRead(host);
  const kernelTrash =
    host.config.kernelRead?.trashSession ?? kernelRead?.trashSession;
  if (kernelTrash) {
    await kernelTrash(sessionId);
  } else {
    const kernelDelete =
      host.config.kernelRead?.deleteSession ?? kernelRead?.deleteSession;
    if (kernelDelete) await kernelDelete(sessionId);
  }
  host.sessionStore?.invalidate(sessionId);

  host.eventBus?.emit(
    createSessionLifecycleEvent('messages:deleted', sessionId, {
      sessionKey: sessionId,
      metadata: { messageIds: [], messageCount: 0 },
    })
  );
  host.eventBus?.emit(
    createSessionLifecycleEvent('session:deleted', sessionId, {
      sessionKey: sessionId,
      metadata: { messageIds: [], messageCount: 0 },
    })
  );

  const remoteSession = host.remoteSessions.get(sessionId);
  if (remoteSession) {
    remoteSession.disconnect();
    host.remoteSessions.delete(sessionId);
  }
  const ws = host.webSockets.get(sessionId);
  if (ws) {
    ws.close();
    host.webSockets.delete(sessionId);
  }
  logger.info('deleteSession:完成', {
    sessionId,
    costMs: Date.now() - startedAt,
  });
}
