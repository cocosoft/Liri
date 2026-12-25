import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearNoteDraft,
  draftDiffersFromBaseline,
  noteDraftKey,
  readNoteDraft,
  writeNoteDraft,
} from "../notesDraft";

class MemoryStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});

describe("notesDraft", () => {
  it("写入后可读回草稿，并按 id 隔离", () => {
    writeNoteDraft("note-1", { title: "t1", content: "c1" });
    writeNoteDraft(null, { title: "new", content: "draft" });

    expect(readNoteDraft("note-1")).toMatchObject({
      title: "t1",
      content: "c1",
    });
    expect(readNoteDraft(null)).toMatchObject({
      title: "new",
      content: "draft",
    });
    expect(readNoteDraft("note-2")).toBeNull();
    expect(noteDraftKey(null)).not.toBe(noteDraftKey("note-1"));
  });

  it("清理草稿后返回 null", () => {
    writeNoteDraft("note-1", { title: "t", content: "c" });
    clearNoteDraft("note-1");
    expect(readNoteDraft("note-1")).toBeNull();
  });

  it("损坏 JSON 或结构不符按无草稿处理", () => {
    localStorage.setItem(noteDraftKey("bad-json"), "{not-json");
    expect(readNoteDraft("bad-json")).toBeNull();
    localStorage.setItem(
      noteDraftKey("bad-shape"),
      JSON.stringify({ title: 123, content: null }),
    );
    expect(readNoteDraft("bad-shape")).toBeNull();
  });

  it("与基线比较：标题或正文任一处不同即视为有草稿差异", () => {
    expect(draftDiffersFromBaseline(null, "t", "c")).toBe(false);
    expect(
      draftDiffersFromBaseline(
        { title: "t", content: "c", savedAt: 0 },
        "t",
        "c",
      ),
    ).toBe(false);
    expect(
      draftDiffersFromBaseline(
        { title: "t2", content: "c", savedAt: 0 },
        "t",
        "c",
      ),
    ).toBe(true);
    expect(
      draftDiffersFromBaseline(
        { title: "t", content: "c2", savedAt: 0 },
        "t",
        "c",
      ),
    ).toBe(true);
  });
});
