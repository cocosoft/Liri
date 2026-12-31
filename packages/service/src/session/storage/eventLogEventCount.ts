/**
 * EventLog 轻量事件计数（不构建完整快照/不保留事件对象）。
 *
 * 从 EventLogStorage 拆出以守 R04-001；逐行解析后立即丢弃，仅累计有效事件数。
 */
import type * as readline from 'readline';
import { eventFilePathsInOrder, iterateEventFiles } from './eventSegments';
import { extractEventFromLine } from './eventLineParse';

export async function countEventLogEvents(
  sessionDir: string,
  filePath: string,
  openRl: (file: string, start?: number) => readline.Interface
): Promise<number> {
  const files = eventFilePathsInOrder(sessionDir, filePath);
  let count = 0;
  for await (const { line } of iterateEventFiles(files, openRl)) {
    if (!line.trim()) continue;
    count += extractEventFromLine(line).events.length;
  }
  return count;
}
