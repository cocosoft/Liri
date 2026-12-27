/**
 * 事件写入单事件体量守卫（2026-12-27 Phase 40，P0-2）
 *
 * 背景：会话 `session_my4y4ezt932923542e` 因二进制文件经 send-to-ai 拼入
 * `user/message`，产生约 39MB/78MB 事件行并永久滞留在 events.jsonl，导致
 * 读取扫描/压缩/内核迁移异常。内核读侧已有 16MB 行上限（eventTooLarge），
 * 写入侧却无限制 ⇒ 在此统一设 8MB（低于内核上限一半，留安全余量）拒收。
 *
 * 放在独立模块的原因：EventLogStorage.ts 卡在 2000 行规则上限附近，
 * 宿主只保留序列化+守卫两行调用。
 */
import type { LiriEvent } from '@modules/session/types/events';
import { reportInvalidAppend } from './eventAppendRejection';

/** 单条事件（含 JSONL 换行）允许写入的最大 UTF-8 字节数 */
export const MAX_EVENT_BYTES = 8 * 1024 * 1024;

/**
 * 序列化事件为 JSONL 行并执行体量守卫。
 * 超限时通过 `reportInvalidAppend` 上报（EventLogAppendResult.reason = 'event-too-large'），
 * 返回 `null` 表示拒绝写入（事件不落盘、不推进 seq）。
 */
export function serializeEventLineForAppend(
  sessionId: string,
  event: LiriEvent
): string | null {
  const line = JSON.stringify(event) + '\n';
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > MAX_EVENT_BYTES) {
    reportInvalidAppend(
      sessionId,
      event,
      `${bytes} bytes > ${MAX_EVENT_BYTES} bytes`,
      'EVENT_APPEND_TOO_LARGE'
    );
    return null;
  }
  return line;
}
