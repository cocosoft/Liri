import { beforeEach, describe, expect, it } from "vitest";
import {
  draftDiffersFromBaseline,
  noteDraftKey,
  readNoteDraft,
  writeNoteDraft,
} from "../notesDraft";

beforeEach(() => {
  localStorage.clear();
});

describe("notesDraft 标签草稿 (#1258)", () => {
  it("保存并读取 tags 文本", () => {
    writeNoteDraft("note-1", {
      title: "标题",
      content: "正文",
      tags: "工作, 重要",
    });
    const draft = readNoteDraft("note-1");
    expect(draft?.title).toBe("标题");
    expect(draft?.content).toBe("正文");
    expect(draft?.tags).toBe("工作, 重要");
    expect(typeof draft?.savedAt).toBe("number");
  });

  it("兼容旧草稿缺少 tags 字段", () => {
    localStorage.setItem(
      noteDraftKey("old-note"),
      JSON.stringify({ title: "旧标题", content: "旧正文", savedAt: 10 }),
    );
    const draft = readNoteDraft("old-note");
    expect(draft?.title).toBe("旧标题");
    expect(draft?.content).toBe("旧正文");
    expect(draft?.tags).toBeUndefined();
    expect(draft?.savedAt).toBe(10);
  });

  it("draftDiffersFromBaseline 比较标签改动", () => {
    const draft = {
      title: "标题",
      content: "正文",
      tags: "工作, 重要",
      savedAt: 1,
    };
    expect(draftDiffersFromBaseline(draft, "标题", "正文", "工作")).toBe(true);
    expect(draftDiffersFromBaseline(draft, "标题", "正文", "工作, 重要")).toBe(
      false,
    );
    // 旧调用方不传 tags 时维持仅标题/正文比较
    expect(draftDiffersFromBaseline(draft, "标题", "正文")).toBe(false);
    expect(
      draftDiffersFromBaseline(
        { title: "标题", content: "正文", savedAt: 1 },
        "标题",
        "正文",
        "工作",
      ),
    ).toBe(true);
  });
});
