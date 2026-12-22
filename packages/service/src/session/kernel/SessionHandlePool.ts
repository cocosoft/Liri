/**
 * 阶段 P2（2026-12-22）：新内核按会话写句柄池。
 *
 * - `getHandle` 对同一会话并发打开做单飞（避免池内并发触发 SESSION_ALREADY_OWNED）；
 * - 打开的写句柄按会话复用，支持批量 append、flush 屏障与显式/统一关闭；
 * - 不改变 SessionPersistencePort 的单写者语义：一个池 + 一个外部写者仍互斥。
 */
import type {
  SessionAppendResult,
  SessionEventInput,
  SessionHandle,
  SessionPersistencePort,
} from '../contracts/sessionPersistenceContract';

export class SessionHandlePool {
  private readonly handles = new Map<string, SessionHandle>();
  private readonly opening = new Map<string, Promise<SessionHandle>>();

  constructor(private readonly port: SessionPersistencePort) {}

  async getHandle(sessionId: string): Promise<SessionHandle> {
    const existing = this.handles.get(sessionId);
    if (existing) return existing;
    const pending = this.opening.get(sessionId);
    if (pending) return pending;

    const promise = this.port
      .openForWrite(sessionId)
      .then((handle) => {
        this.handles.set(sessionId, handle);
        return handle;
      })
      .finally(() => {
        if (this.opening.get(sessionId) === promise) {
          this.opening.delete(sessionId);
        }
      });
    this.opening.set(sessionId, promise);
    return promise;
  }

  async append(
    sessionId: string,
    event: SessionEventInput
  ): Promise<SessionAppendResult> {
    const handle = await this.getHandle(sessionId);
    return handle.append(event);
  }

  async appendMany(
    sessionId: string,
    events: readonly SessionEventInput[]
  ): Promise<SessionAppendResult[]> {
    const handle = await this.getHandle(sessionId);
    const results: SessionAppendResult[] = [];
    for (const event of events) {
      results.push(await handle.append(event));
    }
    return results;
  }

  async flush(sessionId: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    if (handle) await handle.flush();
  }

  async flushAll(): Promise<void> {
    for (const handle of this.handles.values()) {
      await handle.flush();
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    // 若仍在打开中，先等待完再关闭（避免句柄泄漏）
    const pending = this.opening.get(sessionId);
    if (pending) {
      try {
        await pending;
      } catch (err) {
        // @ignore-catch — 打开失败时无句柄可关闭，错误由调用方原路径上抛
        void err;
      }
    }
    const handle = this.handles.get(sessionId);
    if (!handle) return;
    this.handles.delete(sessionId);
    await handle.close();
  }

  async closeAll(): Promise<void> {
    const ids = new Set([
      ...this.handles.keys(),
      ...this.opening.keys(),
    ]);
    for (const sessionId of ids) {
      await this.closeSession(sessionId);
    }
  }

  get openSessionCount(): number {
    return this.handles.size;
  }
}
