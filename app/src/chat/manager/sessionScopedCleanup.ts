/**
 * P1-5（2026-12-22）：按 moduleType 精确注销 TAOR/PlanDriven/pending/loopDetector 会话级缓存。
 *
 * 原 `clearAllSessions(moduleType)` 无条件注销全部会话的进程级 TAOR 登记与实例缓存，
 * 会误伤其他模块仍在运行的会话；这里按会话 metadata 的模块类型过滤。
 */
import { resolveSessionModuleType } from '@modules/session/types/sessionModuleType';

export interface ScopedRegistryLike {
  sessions(): string[];
  dispose(sessionId: string): void;
  disposeAll(): void;
}

export interface SessionScopedCleanupPort {
  taorLoops: ScopedRegistryLike;
  planDrivenLoops: ScopedRegistryLike;
  pendingInteractions: ScopedRegistryLike;
  loopDetectors: ScopedRegistryLike;
  chatSessions: Map<string, { metadata?: Record<string, unknown> }>;
  unregister: (sessionId: string) => void;
}

export function unregisterSessionScopedCaches(
  port: SessionScopedCleanupPort,
  moduleType?: string
): void {
  if (moduleType === undefined) {
    for (const sessionId of port.taorLoops.sessions()) {
      port.unregister(sessionId);
    }
    port.taorLoops.disposeAll();
    port.planDrivenLoops.disposeAll();
    port.pendingInteractions.disposeAll();
    port.loopDetectors.disposeAll();
    return;
  }
  const targetIds = port.taorLoops.sessions().filter((sessionId) => {
    const md = port.chatSessions.get(sessionId)?.metadata;
    return resolveSessionModuleType(md) === moduleType;
  });
  for (const sessionId of targetIds) {
    port.unregister(sessionId);
    port.taorLoops.dispose(sessionId);
    port.planDrivenLoops.dispose(sessionId);
    port.pendingInteractions.dispose(sessionId);
    port.loopDetectors.dispose(sessionId);
  }
}
