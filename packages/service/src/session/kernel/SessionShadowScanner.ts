/**
 * 阶段 P3（2026-12-22）：只读影子扫描器。
 *
 * 读取旧 messages.jsonl 投影与新内核事件日志，调用 `compareLegacyMessagesWithKernelEvents`
 * 产出可定位 mismatch 报告；全程只读（不修复、不写入、不改盘）。
 */
import fs from 'fs/promises';
import path from 'path';

import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '../types/events';
import type { UnifiedMessage } from '../types/UnifiedMessage';
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
import { SessionNotFoundError } from '../contracts/sessionPersistenceContract';
import { parseLegacyMessagesJsonl } from './LegacyMessagesMigration';
import { parseLegacyEventsJsonl } from './LegacyEventsMigration';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import {
  compareLegacyMessagesWithKernelEvents,
  type ShadowComparisonReport,
} from './SessionShadowCompare';
import {
  applySessionProjectionOverlay,
  readSessionProjectionOverlayFromMetadataFile,
  type SessionProjectionOverlay,
} from './SessionMessageProjectionOverlay';
import {
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
  type SessionCanonicalDiffReport,
} from './SessionCanonicalDigest';
import { listLegacySessionSources } from './LegacySessionLayout';

const logger = getLogger('session:kernel:shadowScanner');

/** 2026-12-26：同进程内 missing-* 告警按 sessionId+status 去重，避免每轮扫描刷屏 */
const warnedMissingKeys = new Set<string>();
function warnMissingOnce(
  status: 'missing-legacy' | 'missing-kernel',
  sessionId: string,
  message: string,
  meta: Record<string, unknown>
): void {
  const key = `${status}:${sessionId}`;
  if (warnedMissingKeys.has(key)) {
    // issue #2607：重复缺失状态不再输出 debug（避免轮询型扫描刷爆日志）
    return;
  }
  warnedMissingKeys.add(key);
  // 2026-12-26：missing-kernel 是新会话（尚未写入内核）常态，降为 debug；
  // missing-legacy 仍保留 warn 以便发现旧投影缺失。
  if (status === 'missing-kernel') {
    logger.debug(message, meta);
  } else {
    logger.warn(message, meta);
  }
}

/** 测试隔离：清空 missing-* 告警去重状态 */
export function resetShadowScannerWarnState(): void {
  warnedMissingKeys.clear();
}

export type ShadowScanStatus =
  | 'compared'
  | 'missing-legacy'
  | 'missing-kernel'
  | 'empty-legacy';

export interface ShadowScanResult {
  sessionId: string;
  status: ShadowScanStatus;
  legacyPath: string;
  legacyMessages: number;
  kernelEvents: number;
  badLines: number;
  /** status === 'compared' 时存在 */
  report?: ShadowComparisonReport;
  /** #Phase A：canonical digest 差分报告（首个分歧消息/字段，只读） */
  canonicalDiff?: SessionCanonicalDiffReport;
  /** status === 'compared' 且 report.ok=false 时为 false */
  ok: boolean;
}

export interface ShadowScanOptions {
  sessionId: string;
  /** 旧 messages.jsonl / events.jsonl 路径 */
  legacyFilePath: string;
  port: SessionPersistencePort;
  /** 可选：旧会话 session.json 路径（缺省取 legacyFilePath 同目录 session.json） */
  sessionMetadataPath?: string;
}

async function readLegacyProjectionOverlay(
  legacyFilePath: string,
  explicitPath?: string
): Promise<SessionProjectionOverlay | null> {
  const metadataPath =
    explicitPath ?? path.join(path.dirname(legacyFilePath), 'session.json');
  return readSessionProjectionOverlayFromMetadataFile(metadataPath);
}

export async function scanSessionShadow(
  options: ShadowScanOptions
): Promise<ShadowScanResult> {
  const { sessionId, legacyFilePath, port } = options;

  let raw: string;
  try {
    raw = await fs.readFile(legacyFilePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      warnMissingOnce(
        'missing-legacy',
        sessionId,
        'shadowScanner: 旧投影文件不存在，跳过对比',
        {
          sessionId,
          legacyFilePath,
        }
      );
      return {
        sessionId,
        status: 'missing-legacy',
        legacyPath: legacyFilePath,
        legacyMessages: 0,
        kernelEvents: 0,
        badLines: 0,
        ok: false,
      };
    }
    throw err;
  }

  // 旧数据源：messages.jsonl（v0 投影）或 events.jsonl（v1 事件日志）
  let legacyMessages: unknown[];
  let badLines: number;
  if (path.basename(legacyFilePath) === 'events.jsonl') {
    const parsedEvents = parseLegacyEventsJsonl(raw);
    badLines = parsedEvents.badLines;
    legacyMessages = deriveSessionSurface(parsedEvents.events)
      .messages as unknown as unknown[];
  } else {
    const parsed = parseLegacyMessagesJsonl(raw);
    badLines = parsed.badLines;
    legacyMessages = parsed.messages as unknown as unknown[];
  }
  if (legacyMessages.length === 0) {
    return {
      sessionId,
      status: 'empty-legacy',
      legacyPath: legacyFilePath,
      legacyMessages: 0,
      kernelEvents: 0,
      badLines,
      ok: badLines === 0,
    };
  }
  // 旧 UI 读派生消息时会应用 metadata 删除墓碑与编辑覆盖；影子对比必须同口径，
  // 否则已删除/改写的消息会被误判为内核多出或内容不一致。
  const overlay = await readLegacyProjectionOverlay(
    legacyFilePath,
    options.sessionMetadataPath
  );
  legacyMessages = applySessionProjectionOverlay(
    legacyMessages as Array<{
      id: string;
      lastEventSeq?: number;
      blocks?: unknown;
    }>,
    overlay
  ) as unknown[];

  let events: LiriEvent[];
  try {
    const reader = await port.openReadOnly(sessionId);
    events = [];
    try {
      for await (const event of reader.readAll()) {
        events.push(event);
      }
    } finally {
      await reader.close();
    }
  } catch (err) {
    if (err instanceof SessionNotFoundError) {
      warnMissingOnce(
        'missing-kernel',
        sessionId,
        'shadowScanner: 新内核会话不存在，无法对比',
        { sessionId }
      );
      return {
        sessionId,
        status: 'missing-kernel',
        legacyPath: legacyFilePath,
        legacyMessages: legacyMessages.length,
        kernelEvents: 0,
        badLines,
        ok: false,
      };
    }
    throw err;
  }

  const report = compareLegacyMessagesWithKernelEvents(
    legacyMessages as UnifiedMessage[],
    events,
    overlay
  );
  // Phase A：canonical digest 差分预言机（忽略身份/运行时字段，只比较消息与计数）
  const derivedMessages = deriveSessionSurface(events, overlay).messages;
  const identity = {
    sessionId,
    generation: 1,
    lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
    eventCount: events.length,
  };
  const canonicalDiff = diffCanonicalSessionDigests(
    computeCanonicalSessionDigest({
      ...identity,
      messages: legacyMessages as Array<{ role: string }>,
    }),
    computeCanonicalSessionDigest({
      ...identity,
      messages: derivedMessages as unknown as Array<{ role: string }>,
    })
  );
  return {
    sessionId,
    status: 'compared',
    legacyPath: legacyFilePath,
    legacyMessages: legacyMessages.length,
    kernelEvents: events.length,
    badLines,
    report,
    canonicalDiff,
    ok: report.ok,
  };
}

export interface ShadowScanBatchOptions {
  port: SessionPersistencePort;
  /** 会话列表与各自旧投影路径 */
  targets: Array<{ sessionId: string; legacyFilePath: string }>;
}

export interface ShadowScanBatchResult {
  total: number;
  okCount: number;
  mismatchCount: number;
  missingCount: number;
  results: ShadowScanResult[];
}

export function summarizeShadowResults(
  results: ShadowScanResult[]
): ShadowScanBatchResult {
  const okCount = results.filter((r) => r.status === 'compared' && r.ok).length;
  const mismatchCount = results.filter(
    (r) => r.status === 'compared' && !r.ok
  ).length;
  const missingCount = results.filter(
    (r) => r.status === 'missing-legacy' || r.status === 'missing-kernel'
  ).length;
  return {
    total: results.length,
    okCount,
    mismatchCount,
    missingCount,
    results,
  };
}

export async function scanSessionsShadowBatch(
  options: ShadowScanBatchOptions
): Promise<ShadowScanBatchResult> {
  const results: ShadowScanResult[] = [];
  for (const target of options.targets) {
    results.push(
      await scanSessionShadow({
        sessionId: target.sessionId,
        legacyFilePath: target.legacyFilePath,
        port: options.port,
      })
    );
  }
  return summarizeShadowResults(results);
}

export interface ShadowDirectoryScanOptions {
  legacySessionsDir: string;
  port: SessionPersistencePort;
}

/**
 * 旧会话目录批量只读影子扫描：目录约定 `<legacySessionsDir>/<sessionId>/messages.jsonl`。
 */
export async function scanLegacySessionsDirectoryShadow(
  options: ShadowDirectoryScanOptions
): Promise<ShadowScanBatchResult> {
  const { legacySessionsDir, port } = options;
  const sources = await listLegacySessionSources(legacySessionsDir);
  const results: ShadowScanResult[] = [];
  for (const source of sources) {
    // v1 事件日志优先于 v0 投影（与 inventory 来源判定口径一致）
    const legacyFilePath = source.hasEvents
      ? source.eventsFilePath
      : source.messagesFilePath;
    results.push(
      await scanSessionShadow({
        sessionId: source.sessionId,
        legacyFilePath,
        port,
      })
    );
  }
  results.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return summarizeShadowResults(results);
}
