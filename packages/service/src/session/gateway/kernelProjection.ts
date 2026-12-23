/**
 * SessionGateway 内核投影事件写入钩子与全局提供器注册。
 *
 * 消息删除/编辑的读时投影覆盖（删除墓碑 + 消息编辑）在旧链存于 session.json metadata；
 * 新内核会话额外追加只追加事件 `session/message_projection` 快照，使投影语义自包含于事件日志。
 */
import type { SessionProjectionOverlay } from "../kernel/SessionMessageProjectionOverlay.js";

export interface SessionGatewayKernelProjection {
  appendProjection(
    sessionId: string,
    overlay: SessionProjectionOverlay,
  ): Promise<{ ok: boolean; skipped?: boolean; reason?: string }>;
}

type KernelProjectionProvider = () => SessionGatewayKernelProjection | null;

let globalProvider: KernelProjectionProvider | null = null;

export function setSessionGatewayKernelProjectionProvider(
  provider: KernelProjectionProvider | null,
): void {
  globalProvider = provider;
}

export function getSessionGatewayKernelProjectionProvider(): SessionGatewayKernelProjection | null {
  if (!globalProvider) return null;
  try {
    return globalProvider();
  } catch {
    // @ignore-catch — 提供器异常不阻断旧链消息修改
    return null;
  }
}
