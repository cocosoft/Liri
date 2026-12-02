/**
 * P0（2026-12-02）：前端档位表与共享契约不得漂移。
 *
 * 前端 `REPLY_MODES` 只能从 `shared/types/reply-mode.ts` 投影；本用例锁住
 * 投影结果与契约一致，防止任一端新增档位后另一端静默漏渲染。
 */
import { describe, expect, it } from "vitest";
import { REPLY_MODE_SPECS } from "@shared/types/reply-mode";
import {
  REPLY_MODES,
  toChatMode,
  type ReplyChatMode,
} from "../components/ChatArea/replyModeOptions";

describe("回答模式契约（前端投影）", () => {
  it("REPLY_MODES 与共享契约的 key 顺序、labelKey、chatMode 完全一致", () => {
    expect(REPLY_MODES.map((mode) => mode.key)).toEqual(
      REPLY_MODE_SPECS.map((spec) => spec.key),
    );
    for (const spec of REPLY_MODE_SPECS) {
      const option = REPLY_MODES.find((mode) => mode.key === spec.key);
      expect(option?.labelKey).toBe(spec.labelKey);
      expect(option?.chatMode).toBe(spec.chatMode);
    }
  });

  it("quick 在协议上等同 auto", () => {
    expect(toChatMode("quick")).toBe("auto");
  });

  it("toChatMode 对每个档位返回契约里的 chatMode", () => {
    for (const spec of REPLY_MODE_SPECS) {
      const expected: ReplyChatMode = spec.chatMode;
      expect(toChatMode(spec.key)).toBe(expected);
    }
  });
});
