/**
 * 「回答模式」档位表（前端控制面简化 A′，2026-11-05）
 *
 * 把原先并列的「模式 + 详略 + 快速模式」三个旋钮合并为**一个**选择器
 * （对标 Copilot 的响应模式 / ChatGPT 把 effort 放进模型选择器）。
 *
 * ⚠️ 唯一实现：档位定义在共享契约 `shared/types/reply-mode.ts`，前端只做**投影**
 * （组件与 `ChatInput` 都从这里取，禁止在别处再写一份 if/switch）。
 *
 * 映射口径：
 * - `chat_mode` 随消息下发（后端落到会话 `metadata.chatMode`）；
 *   快速档在协议上就是 `auto`，区别由全局 `fastMode` 承担。
 * - `effortLevel` 统一为 `auto`：思考预算交给模式本身（`deep` 的 thinkingFloor），
 *   避免「详略 high」与「深度思考」争同一个预算（方案 §3 P1）。
 */

import {
  REPLY_MODE_SPECS,
  type ReplyChatMode,
  type ReplyMode,
} from "@shared/types/reply-mode";

export type { ReplyChatMode, ReplyMode } from "@shared/types/reply-mode";

export interface ReplyModeOption {
  key: ReplyMode;
  labelKey: string;
  /** 档位说明 i18n key（菜单内直接显示在选项下方） */
  descKey: string;
  /** 后端 `chat_mode`（快速档 = auto） */
  chatMode: ReplyChatMode;
}

/**
 * 6 档顺序即菜单顺序（派生自共享契约）。
 * `creative` 必须保留：它是唯一会裁掉终端工具的模式（`chatModePolicy#EXEC_TOOL_NAMES`）；
 * `research` 走独立链路（`researchService`），UI 上单独标注。
 */
export const REPLY_MODES: readonly ReplyModeOption[] = REPLY_MODE_SPECS.map(
  (spec) => ({
    key: spec.key,
    labelKey: spec.labelKey,
    descKey: spec.descKey,
    chatMode: spec.chatMode,
  }),
);

/** UI 档位 → 后端 `chat_mode`（快速档在协议上等同 auto） */
export function toChatMode(mode: ReplyMode): ReplyChatMode {
  return REPLY_MODES.find((item) => item.key === mode)?.chatMode ?? "auto";
}

/**
 * 选择器**显示**档位（P2b，2026-12-02）。
 *
 * 「快速」= 全局 `fastMode` 开 + 后端档位 `auto`（低成本模型）。
 * 二者可能被不同入口改变（设置页 / `/fast` 命令），此时若仍显示「智能问答」，
 * 用户看到的档位与实际使用的模型不同源。故显示值由本函数派生：
 * - `fastMode === true` 且实际档位为 `auto` ⇒ 显示 `quick`；
 * - 其余情况原样显示（`null` = 尚未读到，按未开启处理，不做猜测）。
 */
export function resolveDisplayedReplyMode(
  mode: ReplyMode,
  fastMode: boolean | null,
): ReplyMode {
  return fastMode === true && mode === "auto" ? "quick" : mode;
}
