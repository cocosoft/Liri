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
  resolveDisplayedReplyMode,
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
      expect(option?.descKey).toBe(spec.descKey);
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

describe("P2b：选择器显示值由 fastMode 派生", () => {
  it("fastMode 开启且档位为 auto ⇒ 显示 quick", () => {
    expect(resolveDisplayedReplyMode("auto", true)).toBe("quick");
  });

  it("fastMode 关闭 / 尚未读到 ⇒ 原样显示", () => {
    expect(resolveDisplayedReplyMode("auto", false)).toBe("auto");
    expect(resolveDisplayedReplyMode("auto", null)).toBe("auto");
  });

  it("显式档位不被 fastMode 覆盖（deep / code / creative / research）", () => {
    for (const mode of ["deep", "code", "creative", "research"] as const) {
      expect(resolveDisplayedReplyMode(mode, true)).toBe(mode);
      expect(resolveDisplayedReplyMode(mode, false)).toBe(mode);
    }
  });

  it("quick 本身保持 quick（含 fastMode 尚未读到的场景）", () => {
    expect(resolveDisplayedReplyMode("quick", true)).toBe("quick");
    expect(resolveDisplayedReplyMode("quick", null)).toBe("quick");
  });
});
