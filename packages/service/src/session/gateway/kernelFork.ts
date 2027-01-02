/**
 * SessionGateway 内核 fork 能力钩子与全局提供器注册。
 *
 * 未注册或提供器返回 null 时，`SessionGateway.forkSession` 返回 provider unavailable（无旧事件日志回退）；
 * 内核承载会话必须由提供器完成前缀复制，避免源/子事件落到旧分区导致分叉丢失。
 */
import type { LiriEvent } from '../types/events.js';
import type {
  KernelForkPostSeedEvent,
  KernelForkSyntheticCloser,
} from '../kernel/SessionFork.js';

export interface SessionGatewayKernelFork {
  isKernelSession(sessionId: string): Promise<boolean>;
  readEvents(sessionId: string): Promise<LiriEvent[] | null>;
  seedFork(input: {
    sourceId: string;
    childId: string;
    events: readonly LiriEvent[];
    syntheticClosers?: readonly KernelForkSyntheticCloser[];
    postSeedEvents?: readonly KernelForkPostSeedEvent[];
  }): Promise<{ ok: boolean; copied: number; error?: string }>;
  deleteFork(childId: string): Promise<void>;
}

type KernelForkProvider = () => SessionGatewayKernelFork | null;

let globalProvider: KernelForkProvider | null = null;

export function setSessionGatewayKernelForkProvider(
  provider: KernelForkProvider | null
): void {
  globalProvider = provider;
}

export function getSessionGatewayKernelForkProvider(): SessionGatewayKernelFork | null {
  if (!globalProvider) return null;
  try {
    return globalProvider();
  } catch {
    // @ignore-catch — 提供器异常不阻断 fork 回退逻辑
    return null;
  }
}
