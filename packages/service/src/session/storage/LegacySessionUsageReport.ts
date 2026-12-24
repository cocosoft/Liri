/**
 * Task 19：旧会话目录只读收口报告（不修改磁盘、不自动删除历史）。
 */
import fs from "fs/promises";
import path from "path";

export interface LegacySessionUsageReport {
  sessionsRoot: string;
  totalLegacySessions: number;
  sessionsWithEventsJsonl: number;
  sessionsWithMessagesJsonl: number;
  sessionIds: string[];
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export async function buildLegacySessionUsageReport(
  sessionsRoot: string,
): Promise<LegacySessionUsageReport> {
  let roots: Array<{ isDirectory(): boolean; name: string }>;
  try {
    roots = await fs.readdir(sessionsRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        sessionsRoot,
        totalLegacySessions: 0,
        sessionsWithEventsJsonl: 0,
        sessionsWithMessagesJsonl: 0,
        sessionIds: [],
      };
    }
    throw err;
  }
  const sessionIds: string[] = [];
  let withEvents = 0;
  let withMessages = 0;
  for (const root of roots) {
    if (!root.isDirectory()) continue;
    const bucket = path.join(sessionsRoot, root.name);
    let children: Array<{ isDirectory(): boolean; name: string }>;
    try {
      children = await fs.readdir(bucket, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const child of children) {
      if (!child.isDirectory() || !child.name.startsWith("session_")) continue;
      const sessionDir = path.join(bucket, child.name);
      sessionIds.push(child.name);
      if (await fileExists(path.join(sessionDir, "events.jsonl"))) {
        withEvents += 1;
      }
      if (await fileExists(path.join(sessionDir, "messages.jsonl"))) {
        withMessages += 1;
      }
    }
  }
  return {
    sessionsRoot,
    totalLegacySessions: sessionIds.length,
    sessionsWithEventsJsonl: withEvents,
    sessionsWithMessagesJsonl: withMessages,
    sessionIds: sessionIds.sort(),
  };
}
