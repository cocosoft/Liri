/**
 * 阶段 P3（2026-12-22）：只读影子扫描器。
 *
 * 读取旧 messages.jsonl 投影与新内核事件日志，调用 `compareLegacyMessagesWithKernelEvents`
 * 产出可定位 mismatch 报告；全程只读（不修复、不写入、不改盘）。
 */
import fs from "fs/promises";
import path from "path";
import { getLogger } from "@openliri/infra/monitoring";
import type { LiriEvent } from "../types/events";
import type { UnifiedMessage } from "../types/UnifiedMessage";
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";
import { SessionNotFoundError } from "../contracts/sessionPersistenceContract";
import { parseLegacyMessagesJsonl } from "./LegacyMessagesMigration";
import { parseLegacyEventsJsonl } from "./LegacyEventsMigration";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import {
  compareLegacyMessagesWithKernelEvents,
  type ShadowComparisonReport,
} from "./SessionShadowCompare";
import {
  applySessionProjectionOverlay,
  type SessionProjectionOverlay,
} from "./SessionMessageProjectionOverlay";

const logger = getLogger("session:kernel:shadowScanner");

export type ShadowScanStatus =
  "compared" | "missing-legacy" | "missing-kernel" | "empty-legacy";

export interface ShadowScanResult {
  sessionId: string;
  status: ShadowScanStatus;
  legacyPath: string;
  legacyMessages: number;
  kernelEvents: number;
  badLines: number;
  /** status === 'compared' 时存在 */
  report?: ShadowComparisonReport;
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
  explicitPath?: string,
): Promise<SessionProjectionOverlay | null> {
  const metadataPath =
    explicitPath ?? path.join(path.dirname(legacyFilePath), "session.json");
  let raw: string;
  try {
    raw = await fs.readFile(metadataPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as { metadata?: unknown };
    const metadata =
      parsed && typeof parsed === "object" ? parsed.metadata : undefined;
    if (!metadata || typeof metadata !== "object") return null;
    const record = metadata as Record<string, unknown>;
    return {
      ...(Array.isArray(record.deletedMessageRanges)
        ? {
            deletedMessageRanges:
              record.deletedMessageRanges as SessionProjectionOverlay["deletedMessageRanges"],
          }
        : {}),
      ...(record.messageOverrides && typeof record.messageOverrides === "object"
        ? {
            messageOverrides:
              record.messageOverrides as SessionProjectionOverlay["messageOverrides"],
          }
        : {}),
    };
  } catch (err) {
    logger.warn("shadowScanner: session.json 无法解析，忽略读时投影覆盖", {
      metadataPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function scanSessionShadow(
  options: ShadowScanOptions,
): Promise<ShadowScanResult> {
  const { sessionId, legacyFilePath, port } = options;

  let raw: string;
  try {
    raw = await fs.readFile(legacyFilePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      logger.warn("shadowScanner: 旧投影文件不存在，跳过对比", {
        sessionId,
        legacyFilePath,
      });
      return {
        sessionId,
        status: "missing-legacy",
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
  if (path.basename(legacyFilePath) === "events.jsonl") {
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
      status: "empty-legacy",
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
    options.sessionMetadataPath,
  );
  legacyMessages = applySessionProjectionOverlay(
    legacyMessages as Array<{
      id: string;
      lastEventSeq?: number;
      blocks?: unknown;
    }>,
    overlay,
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
      logger.warn("shadowScanner: 新内核会话不存在，无法对比", { sessionId });
      return {
        sessionId,
        status: "missing-kernel",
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
  );
  return {
    sessionId,
    status: "compared",
    legacyPath: legacyFilePath,
    legacyMessages: legacyMessages.length,
    kernelEvents: events.length,
    badLines,
    report,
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
  results: ShadowScanResult[],
): ShadowScanBatchResult {
  const okCount = results.filter((r) => r.status === "compared" && r.ok).length;
  const mismatchCount = results.filter(
    (r) => r.status === "compared" && !r.ok,
  ).length;
  const missingCount = results.filter(
    (r) => r.status === "missing-legacy" || r.status === "missing-kernel",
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
  options: ShadowScanBatchOptions,
): Promise<ShadowScanBatchResult> {
  const results: ShadowScanResult[] = [];
  for (const target of options.targets) {
    results.push(
      await scanSessionShadow({
        sessionId: target.sessionId,
        legacyFilePath: target.legacyFilePath,
        port: options.port,
      }),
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
  options: ShadowDirectoryScanOptions,
): Promise<ShadowScanBatchResult> {
  const { legacySessionsDir, port } = options;
  let entries: string[];
  try {
    entries = await fs.readdir(legacySessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return summarizeShadowResults([]);
    }
    throw err;
  }
  const results: ShadowScanResult[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".") || entry === "pid") continue;
    const dir = path.join(legacySessionsDir, entry);
    let isDir = false;
    try {
      isDir = (await fs.stat(dir)).isDirectory();
    } catch (err) {
      logger.warn("shadowScanner: 目录条目 stat 失败，跳过", {
        entry,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isDir) continue;
    // 目录内 v1 事件日志优先于 v0 投影（与 inventory 来源判定口径一致）
    let legacyFilePath = path.join(dir, "messages.jsonl");
    try {
      const files = await fs.readdir(dir);
      if (files.includes("events.jsonl")) {
        legacyFilePath = path.join(dir, "events.jsonl");
      }
    } catch (err) {
      logger.warn("shadowScanner: 读取会话目录失败，按缺失旧投影处理", {
        sessionId: entry,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    results.push(
      await scanSessionShadow({
        sessionId: entry,
        legacyFilePath,
        port,
      }),
    );
  }
  results.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return summarizeShadowResults(results);
}
