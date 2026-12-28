import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  executeSideChatSlashCommand,
  planSideChatCommand,
} from "../utils/sideChatCommand";
import { sessionService } from "../services/sessionService";
import { useSessionStore } from "../stores/sessionStore";
import { toastError, toastWarning } from "../stores/toastStore";

vi.mock("../stores/toastStore", () => ({
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("../utils/handleError", () => ({ handleClientError: vi.fn() }));

describe("sidechat /side 命令（Issue #459）", () => {
  it("planSideChatCommand：无会话/nested sidechat 拒绝，普通会话允许", () => {
    expect(planSideChatCommand(null)).toEqual({
      ok: false,
      reason: "no-session",
    });
    expect(planSideChatCommand({ id: "s1", sideChat: true })).toEqual({
      ok: false,
      reason: "nested-sidechat",
    });
    expect(planSideChatCommand({ id: "s1" })).toEqual({
      ok: true,
      sourceId: "s1",
    });
  });

  it("执行 /side：创建 sidechat、加载会话并切换到子会话", async () => {
    const create = vi
      .spyOn(sessionService, "createSideChatSession")
      .mockResolvedValue({
        success: true,
        sessionId: "child-1",
        sideChat: true,
      });
    const loadSessions = vi.fn().mockResolvedValue(undefined);
    const switchSession = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ loadSessions, switchSession } as never);
    try {
      const result = await executeSideChatSlashCommand({ id: "s1" });
      expect(result).toEqual({ ok: true, sessionId: "child-1" });
      expect(create).toHaveBeenCalledWith("s1", undefined, expect.any(String));
      expect(loadSessions).toHaveBeenCalled();
      expect(switchSession).toHaveBeenCalledWith("child-1");
    } finally {
      create.mockRestore();
    }
  });

  it("无会话或嵌套 sidechat 时给 warning，不调用创建", async () => {
    const create = vi.spyOn(sessionService, "createSideChatSession");
    try {
      await executeSideChatSlashCommand(null);
      await executeSideChatSlashCommand({ id: "s1", sideChat: true });
      expect(create).not.toHaveBeenCalled();
      expect(toastWarning).toHaveBeenCalledTimes(2);
    } finally {
      create.mockRestore();
    }
  });

  it("创建失败时 toastError 并返回 create-failed", async () => {
    const create = vi
      .spyOn(sessionService, "createSideChatSession")
      .mockRejectedValue(new Error("boom"));
    try {
      const result = await executeSideChatSlashCommand({ id: "s1" });
      expect(result).toEqual({ ok: false, reason: "create-failed" });
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "boom" })
      );
    } finally {
      create.mockRestore();
    }
  });

  it("斜杠命令清单包含 /side，提交 hook 接入执行函数", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/useChatInputSubmit.ts"),
      "utf8"
    );
    expect(src).toContain('matched.key === "/side"');
    expect(src).toContain("executeSideChatSlashCommand(currentSession)");
  });
});
