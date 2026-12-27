import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  executeSideChatSelectionCommand,
} from "../utils/sideChatCommand";
import { sessionService } from "../services/sessionService";
import { useSessionStore } from "../stores/sessionStore";
import { insertComposerText } from "../lib/composerBridge";

vi.mock("../stores/toastStore", () => ({
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("../utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("../lib/composerBridge", () => ({
  insertComposerText: vi.fn(() => true),
}));

describe("选区直接创建 sidechat", () => {
  it("成功创建后切换并仅向子会话草稿预填选区引用块", async () => {
    const create = vi
      .spyOn(sessionService, "createSideChatSession")
      .mockResolvedValue({
        success: true,
        sessionId: "child-2",
        sideChat: true,
      });
    const loadSessions = vi.fn().mockResolvedValue(undefined);
    const switchSession = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ loadSessions, switchSession } as never);
    try {
      const result = await executeSideChatSelectionCommand(
        { id: "parent-1" },
        "选中的第一行\n第二行"
      );
      expect(result).toEqual({ ok: true, sessionId: "child-2" });
      expect(create).toHaveBeenCalledWith(
        "parent-1",
        undefined,
        expect.any(String)
      );
      expect(loadSessions).toHaveBeenCalled();
      expect(switchSession).toHaveBeenCalledWith("child-2");
      expect(insertComposerText).toHaveBeenCalledWith(
        "> 选中的第一行\n> 第二行\n\n",
        "child-2"
      );
    } finally {
      create.mockRestore();
    }
  });

  it("空选区或 sidechat 来源拒绝，不创建", async () => {
    const create = vi.spyOn(sessionService, "createSideChatSession");
    try {
      expect(
        await executeSideChatSelectionCommand({ id: "p" }, "   ")
      ).toEqual({ ok: false, reason: "empty-quote" });
      expect(
        await executeSideChatSelectionCommand(
          { id: "s", sideChat: true },
          "quote"
        )
      ).toEqual({ ok: false, reason: "nested-sidechat" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it("ChatMessage 接线：选区按钮存在且复用 selection 命令", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatArea/ChatMessage.tsx"),
      "utf8"
    );
    expect(src).toContain("executeSideChatSelectionCommand(");
    expect(src).toContain('data-testid="selection-sidechat-button"');
  });
});
