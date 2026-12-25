import { describe, expect, it } from "vitest";
import { applySectionBatch } from "../utils/sessionSectionBatch";

describe("会话分区批量应用", () => {
  it("逐会话更新并汇总成功/失败，不因单条失败中断", async () => {
    const calls: Array<{ id: string; section: string | null }> = [];
    const result = await applySectionBatch(
      ["s-1", "s-2", "s-3"],
      "工作",
      async (id, section) => {
        calls.push({ id, section });
        if (id === "s-2") throw new Error("boom");
      },
    );
    expect(result.updated).toBe(2);
    expect(result.failed).toEqual([{ id: "s-2", error: "boom" }]);
    expect(calls).toEqual([
      { id: "s-1", section: "工作" },
      { id: "s-2", section: "工作" },
      { id: "s-3", section: "工作" },
    ]);
  });

  it("支持 null 清除分区", async () => {
    const seen: Array<string | null> = [];
    const result = await applySectionBatch(["s-1"], null, async (_id, sec) => {
      seen.push(sec);
    });
    expect(result).toEqual({ updated: 1, failed: [] });
    expect(seen).toEqual([null]);
  });
});
