/**
 * P2a（2026-12-02）：会话 metadata → 回答模式选择器初值。
 *
 * 锁住「切换会话 / 刷新后回显最后生效档位」的解析口径：
 * 只接受契约内取值，缺失或脏值一律 `auto`（不猜测、不改写历史数据）。
 */
import { describe, expect, it } from "vitest";
import { REPLY_MODE_SPECS } from "@shared/types/reply-mode";
import { resolveReplyModeFromSession } from "../components/ChatArea/replyModeSession";

describe("resolveReplyModeFromSession", () => {
  it("缺失 / 空 metadata / 非字符串 ⇒ auto", () => {
    expect(resolveReplyModeFromSession(undefined)).toBe("auto");
    expect(resolveReplyModeFromSession(null)).toBe("auto");
    expect(resolveReplyModeFromSession({})).toBe("auto");
    expect(resolveReplyModeFromSession({ chatMode: 42 })).toBe("auto");
    expect(resolveReplyModeFromSession({ chatMode: null })).toBe("auto");
  });

  it("脏值 ⇒ auto（不因历史脏数据放宽档位）", () => {
    for (const bad of ["", "   ", "turbo", "DeepThink"]) {
      expect(resolveReplyModeFromSession({ chatMode: bad })).toBe("auto");
    }
  });

  it("大小写与首尾空白归一（与后端 resolveChatMode 同口径）", () => {
    expect(resolveReplyModeFromSession({ chatMode: " Deep " })).toBe("deep");
    expect(resolveReplyModeFromSession({ chatMode: "CODE" })).toBe("code");
    expect(resolveReplyModeFromSession({ chatMode: " research " })).toBe(
      "research",
    );
  });

  it("契约内每个档位原样回显（含 UI 专属 quick 与历史 research）", () => {
    for (const spec of REPLY_MODE_SPECS) {
      expect(resolveReplyModeFromSession({ chatMode: spec.key })).toBe(
        spec.key,
      );
    }
  });
});
