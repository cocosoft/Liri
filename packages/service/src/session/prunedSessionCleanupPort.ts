/**
 * 2026-12-28 Issue #1759：定时会话修剪删除会话后的项目台账清理端口。
 *
 * 与 toolScopePort 同位（service → app 禁止反向依赖）：由 app 组合根在启动期
 * 注册实现；未注册时 SessionPruner 跳过，不影响修剪主流程。
 */
export interface PrunedSessionCleanupPort {
  cleanupDeletedSession(
    sessionId: string,
    metadata?: Record<string, unknown>
  ): Promise<void> | void;
}

let cleanupPort: PrunedSessionCleanupPort | undefined;

export function registerPrunedSessionCleanup(
  next: PrunedSessionCleanupPort | undefined
): void {
  cleanupPort = next;
}

export function getPrunedSessionCleanup():
  | PrunedSessionCleanupPort
  | undefined {
  return cleanupPort;
}
