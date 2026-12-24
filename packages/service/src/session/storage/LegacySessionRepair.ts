/**
 * 旧格式会话事件日志崩溃修复批量入口（可 dry-run）。
 *
 * 复用 EventLogStorage 的崩溃修复语义：关闭未闭合 turn 与未闭合 request；
 * 默认只读预检，execute=true 才追加修复事件。
 */
import fs from "fs/promises";
import path from "path";
import { EventLogStorage } from "./EventLogStorage";

export interface LegacySessionRepairOptions {
  sessionsRoot: string;
  sessionId?: string;
  execute?: boolean;
}

export interface LegacySessionRepairEntry {
  sessionId: string;
  hashDir: string;
  openTurns: number[];
  openRequests: number[];
  plannedClosers: number;
  applied: boolean;
  written: number;
}

export interface LegacySessionRepairResult {
  scanned: number;
  withWork: number;
  repaired: number;
  entries: LegacySessionRepairEntry[];
}

export async function listLegacySessionEventTargets(
  sessionsRoot: string,
  sessionId?: string,
): Promise<Array<{ sessionId: string; hashDir: string }>> {
  const targets: Array<{ sessionId: string; hashDir: string }> = [];
  let hashDirs: Array<{ isDirectory(): boolean; name: string }>;
  try {
    hashDirs = await fs.readdir(sessionsRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return targets;
    }
    throw err;
  }
  for (const hashEntry of hashDirs) {
    if (!hashEntry.isDirectory()) continue;
    const hashDir = path.join(sessionsRoot, hashEntry.name);
    let sessionDirs: Array<{ isDirectory(): boolean; name: string }>;
    try {
      sessionDirs = await fs.readdir(hashDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const sessionEntry of sessionDirs) {
      if (!sessionEntry.isDirectory()) continue;
      if (!sessionEntry.name.startsWith("session_")) continue;
      if (sessionId && sessionEntry.name !== sessionId) continue;
      const eventsPath = path.join(
        hashDir,
        sessionEntry.name,
        "events.jsonl",
      );
      try {
        await fs.access(eventsPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      targets.push({
        sessionId: sessionEntry.name,
        hashDir: hashEntry.name,
      });
    }
  }
  return targets;
}

export async function runLegacySessionRepair(
  options: LegacySessionRepairOptions,
): Promise<LegacySessionRepairResult> {
  const targets = await listLegacySessionEventTargets(
    options.sessionsRoot,
    options.sessionId,
  );
  const entries: LegacySessionRepairEntry[] = [];
  let withWork = 0;
  let repaired = 0;
  for (const target of targets) {
    const storage = new EventLogStorage(
      target.sessionId,
      target.hashDir,
      options.sessionsRoot,
    );
    const preview = await storage.interruptedTurnClosers();
    const plannedClosers = preview.closers.length;
    let written = 0;
    if (plannedClosers > 0) withWork += 1;
    if (options.execute === true && plannedClosers > 0) {
      written = await storage.commitInterruptedRepair();
      if (written > 0) repaired += 1;
    }
    entries.push({
      sessionId: target.sessionId,
      hashDir: target.hashDir,
      openTurns: preview.openTurns,
      openRequests: preview.openRequests,
      plannedClosers,
      applied: options.execute === true && written > 0,
      written,
    });
  }
  return {
    scanned: targets.length,
    withWork,
    repaired,
    entries,
  };
}
