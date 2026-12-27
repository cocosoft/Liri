/**
 * KernelRuntimeProvider 投影事件追加/读取实现（P2 切片 18 / issue #1571 自 kernelRuntimeProvider.ts 抽出）
 */
import { stat as fsStat } from 'fs/promises';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { CacheService } from '@openliri/infra/cache/CacheService';
import { KernelSessionRuntime, SessionNotFoundError } from '@modules/session';
import {
  extractSessionProjectionOverlayFromEvents,
  mergeSessionProjectionOverlays,
  readSessionProjectionOverlayFromMetadataFile,
  type SessionProjectionOverlay,
} from '@modules/session/kernel/SessionMessageProjectionOverlay';
import type { LiriEvent } from '@modules/session/types/events';
import type { ScopedStreamAppend } from './sessionExecutionScope';

const logger = getLogger('chat:kernelRuntimeProvider');

export interface KernelSessionRecoveryReport {
  enabled: boolean;
  scanned: number;
  recovered: number;
  failures: number;
}

export interface KernelProjectionHost {
  getKernelStreamAppend(): ScopedStreamAppend | null;
  getRuntime(): KernelSessionRuntime | null;
  isKernelSession(sessionId: string): Promise<boolean>;
  deleteKernelSession(sessionId: string): Promise<void>;
  resolveContext(): { dataDir: string; hash: string; key: string };
  getProjectionOverlayCache(): CacheService<{
    key: string;
    overlay: SessionProjectionOverlay | null;
  }>;
}
/**
 * 把删除墓碑/消息编辑覆盖追加为内核事件快照（事件化投影事实源）；
 * 非内核承载会话返回 skipped，旧链 metadata 仍为权威。
 */
export async function appendProjectionEventImpl(
  host: KernelProjectionHost,
  sessionId: string,
  overlay: SessionProjectionOverlay
): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
  const runtime = host.getRuntime();
  if (!host.getKernelStreamAppend() || !runtime) {
    return { ok: true, skipped: true };
  }
  try {
    if (!(await host.isKernelSession(sessionId))) {
      return {
        ok: true,
        skipped: true,
        reason: 'FACT_SOURCE_LEGACY',
      };
    }
    // 合并事件日志内已有投影快照：避免冷会话/旧 metadata 缺失时用不完整快照
    // 覆盖掉之前的删除墓碑/编辑覆盖（事件日志是事实源，墓碑并集、编辑后写优先）。
    let existingOverlay: SessionProjectionOverlay | null = null;
    try {
      const existingEvents = await runtime.readAllEvents(sessionId);
      existingOverlay =
        extractSessionProjectionOverlayFromEvents(existingEvents);
    } catch (err) {
      if (!(err instanceof SessionNotFoundError)) throw err;
    }
    const mergedOverlay = mergeSessionProjectionOverlays(
      existingOverlay,
      overlay
    );
    const result = await runtime.append(
      sessionId,
      {
        type: 'session/message_projection',
        time: Date.now(),
        data: {
          deletedMessageRanges: mergedOverlay.deletedMessageRanges ?? [],
          messageOverrides: mergedOverlay.messageOverrides ?? {},
        },
      },
      { isNewSession: false, forceKernel: true }
    );
    if (result.ok) {
      await runtime.flush(sessionId);
      return { ok: true };
    }
    if (result.code === 'FACT_SOURCE_LEGACY') {
      return { ok: true, skipped: true, reason: result.code };
    }
    return { ok: false, reason: result.code };
  } catch (err) {
    logger.warn('kernel 投影事件追加失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function readProjectionOverlayImpl(
  host: KernelProjectionHost,
  sessionId: string
): Promise<SessionProjectionOverlay | null> {
  const { dataDir, hash } = host.resolveContext();
  const metadataPath = join(
    dataDir,
    'sessions',
    hash,
    sessionId,
    'session.json'
  );
  let key: string | null = null;
  try {
    const st = await fsStat(metadataPath);
    key = `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    // @ignore-catch — 元数据不可读（缺失/非目录）时降级为不缓存投影，由后续读取兜底
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') key = 'missing';
  }
  if (key) {
    const cached = host.getProjectionOverlayCache().get(sessionId);
    if (cached && cached.key === key) return cached.overlay;
  }
  const overlay =
    await readSessionProjectionOverlayFromMetadataFile(metadataPath);
  if (key) {
    host.getProjectionOverlayCache().delete(sessionId);
    host.getProjectionOverlayCache().set(sessionId, { key, overlay });
  }
  return overlay;
}

export async function readEventsForForkImpl(
  host: KernelProjectionHost,
  sessionId: string
): Promise<LiriEvent[] | null> {
  const runtime = host.getRuntime();
  if (!host.getKernelStreamAppend() || !runtime) return null;
  try {
    return await runtime.readAllEvents(sessionId);
  } catch (err) {
    if (err instanceof SessionNotFoundError) return null;
    throw err;
  }
}

export async function readSessionEventsForKernelImpl(
  host: KernelProjectionHost,
  sessionId: string
): Promise<LiriEvent[] | null> {
  if (!(await host.isKernelSession(sessionId))) return null;
  const runtime = host.getRuntime();
  if (!runtime) return null;
  try {
    return await runtime.readAllEvents(sessionId);
  } catch (err) {
    if (err instanceof SessionNotFoundError) return null;
    throw err;
  }
}

export async function deleteForkSessionImpl(
  host: KernelProjectionHost,
  childId: string
): Promise<void> {
  try {
    await host.deleteKernelSession(childId);
  } catch (err) {
    logger.warn('kernel fork 回滚删除内核子会话失败', {
      childId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
