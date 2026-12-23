/**
 * 会话读时投影覆盖（删除墓碑 + 消息编辑覆盖）。
 *
 * 原始事件保持不可变；旧链把消息删除/编辑结果保存在会话 metadata 中，
 * 新内核影子扫描与兼容读路径必须应用同一投影，避免把已删除/已改写内容
 * 重新暴露给影子门禁或搜索/列表读取。
 */
import {
  isSeqInDeletedRanges,
  type DeletedSeqRange,
} from "../storage/deletedRanges";
import {
  applyMessageOverrides,
  type MessageOverrideMap,
} from "../storage/messageOverrides";

export interface SessionProjectionOverlay {
  deletedMessageRanges?: DeletedSeqRange[];
  messageOverrides?: MessageOverrideMap;
}

export function applySessionProjectionOverlay<
  T extends { id: string; lastEventSeq?: number; blocks?: unknown },
>(messages: readonly T[], overlay?: SessionProjectionOverlay | null): T[] {
  if (!overlay) return [...messages];
  let visible = [...messages];
  if (overlay.deletedMessageRanges?.length) {
    visible = visible.filter(
      (message) =>
        !isSeqInDeletedRanges(
          message.lastEventSeq,
          overlay.deletedMessageRanges,
        ),
    );
  }
  return applyMessageOverrides(visible, overlay.messageOverrides);
}
