/**
 * 会话 → 回答模式选择器初值（P2a，2026-12-02）
 *
 * 背景：`ChatInput` 的档位此前是纯组件 state（`useState("auto")`），
 * 切会话 / 刷新后一律回退 `auto`，而会话 `metadata.chatMode` 仍保留上次档位
 * ⇒ **UI 显示与后端生效档位不同源**（后端模型档位 / 工具集 / 轮次预算 / 思考下限
 * 都按 metadata 生效）。
 *
 * 本模块只做一件事：把会话 metadata 解析成选择器可用的档位。
 * - 取值集合来自共享契约 `REPLY_MODE_SPECS`（单一事实源，不在此另列字符串）；
 * - 缺失 / 非字符串 / 非法值 ⇒ `auto`（conservative，不改写历史数据）；
 * - 大小写与首尾空白归一，与后端 `resolveChatMode` 同口径。
 */

import { REPLY_MODE_SPECS } from "@shared/types/reply-mode";
import type { ReplyMode } from "./replyModeOptions";

/** 契约内全部档位（含 UI 专属的 `quick`；历史数据不会写入它，但解析应如实回显） */
const REPLY_MODE_KEYS: ReadonlySet<string> = new Set(
  REPLY_MODE_SPECS.map((spec) => spec.key),
);

/** 会话 metadata → 选择器初值 */
export function resolveReplyModeFromSession(
  metadata: Record<string, unknown> | null | undefined,
): ReplyMode {
  const raw = metadata?.["chatMode"];
  if (typeof raw !== "string") return "auto";
  const normalized = raw.trim().toLowerCase();
  return REPLY_MODE_KEYS.has(normalized) ? (normalized as ReplyMode) : "auto";
}
