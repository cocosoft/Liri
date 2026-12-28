import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("全局搜索消息/事件定位反馈（Issue #1786）", () => {
  it("GlobalSearchModal 定位前检查已加载消息，未加载时 toast 提示", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/GlobalSearchModal.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("locateLoadedMessage");
    expect(src).toContain("useChatStore.getState().messages");
    expect(src).toContain(
      'toastError(new Error(t("chatInspector.locateMessageNotLoaded")))'
    );
    expect(src).toContain("locateLoadedMessage(messageId)");
    expect(src).toContain("locateLoadedMessage(targetId)");
  });
});
