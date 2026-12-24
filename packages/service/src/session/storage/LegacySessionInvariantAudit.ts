/**
 * 旧会话事件日志只读不变量审计（历史 ILLEGAL_TRANSITION 等不可改写事件的审计路径）。
 *
 * 不修改磁盘，不修复历史事件；只输出每会话重放违规，供归档/隔离决策使用。
 */
import fs from "fs/promises";
import path from "path";
import type { LiriEvent } from "../types/events";
import { isLiriEvent } from "../types/events";
import { replaySessionEvents } from "../state/sessionInvariant";
import { splitJsonLine } from "./eventLineParse";
import { listLegacySessionEventTargets } from "./LegacySessionRepair";

export interface LegacySessionInvariantAuditViolation {
  code: string;
  seq?: number;
  turn?: number;
  detail: Record<string, unknown>;
}

export interface LegacySessionInvariantAuditEntry {
  sessionId: string;
  hashDir: string;
  eventsPath: string;
  eventCount: number;
  violations: LegacySessionInvariantAuditViolation[];
}

export interface LegacySessionInvariantAuditResult {
  scanned: number;
  withViolations: number;
  totalViolations: number;
  entries: LegacySessionInvariantAuditEntry[];
}

export interface LegacySessionInvariantAuditOptions {
  sessionsRoot: string;
  sessionId?: string;
}

export async function auditLegacySessionInvariants(
  options: LegacySessionInvariantAuditOptions,
): Promise<LegacySessionInvariantAuditResult> {
  const targets = await listLegacySessionEventTargets(
    options.sessionsRoot,
    options.sessionId,
  );
  const entries: LegacySessionInvariantAuditEntry[] = [];
  let totalViolations = 0;
  for (const target of targets) {
    const eventsPath = path.join(
      options.sessionsRoot,
      target.hashDir,
      target.sessionId,
      "events.jsonl",
    );
    const raw = await fs.readFile(eventsPath, "utf-8");
    const events: LiriEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      for (const obj of splitJsonLine(line)) {
        if (isLiriEvent(obj)) events.push(obj);
      }
    }
    const replay = replaySessionEvents(events);
    if (replay.violations.length === 0) continue;
    totalViolations += replay.violations.length;
    entries.push({
      sessionId: target.sessionId,
      hashDir: target.hashDir,
      eventsPath,
      eventCount: events.length,
      violations: replay.violations.map((violation) => ({
        code: violation.code,
        ...(violation.seq !== undefined ? { seq: violation.seq } : {}),
        ...(violation.turn !== undefined ? { turn: violation.turn } : {}),
        detail: violation.detail,
      })),
    });
  }
  return {
    scanned: targets.length,
    withViolations: entries.length,
    totalViolations,
    entries,
  };
}
