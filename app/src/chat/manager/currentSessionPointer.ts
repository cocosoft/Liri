/**
 * P1-14（2026-12-22）：当前会话指针的轻量持久化（按 principalKey 分桶）。
 *
 * 背景：后端 current 指针原为纯内存 Map，重启后丢失 ⇒ 启动期临时会话清扫拿不到
 * "当前会话"，会把用户正在使用（超 TTL）的临时会话当陈旧会话删除。
 * 此处仅持久化 last-selected id（不承载消息/元数据），供 ChatManager 写入与启动期读取。
 */
import fs from 'fs';
import { dirname, join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';

type PointerMap = Record<string, string>;

function pointerFilePath(): string {
  return join(resolveDataDir(), 'current-session-pointers.json');
}

function readAll(): PointerMap {
  try {
    const raw = fs.readFileSync(pointerFilePath(), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PointerMap;
    }
  } catch {
    // @ignore-catch — 首次启动/文件损坏：按空表处理（不阻断会话流程）
  }
  return {};
}

export function readCurrentSessionPointer(
  principalKey: string
): string | undefined {
  const value = readAll()[principalKey];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 更新内存分桶并同步持久化指针（ChatManager setter 单行委托） */
export function setCurrentSessionInMap(
  map: Map<string, string>,
  principalKey: string,
  sessionId: string | null
): void {
  if (sessionId === null) map.delete(principalKey);
  else map.set(principalKey, sessionId);
  saveCurrentSessionPointer(principalKey, sessionId);
}

export function saveCurrentSessionPointer(
  principalKey: string,
  sessionId: string | null
): void {
  try {
    const all = readAll();
    if (sessionId === null) {
      if (!(principalKey in all)) return;
      delete all[principalKey];
    } else {
      if (all[principalKey] === sessionId) return;
      all[principalKey] = sessionId;
    }
    const file = pointerFilePath();
    fs.mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    // @ignore-catch — 指针持久化失败只影响重启保护，不得阻断切换/创建会话
  }
}
