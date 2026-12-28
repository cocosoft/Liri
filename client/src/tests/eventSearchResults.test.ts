import { describe, expect, it } from "vitest";
import {
  appendEventSearchHits,
  mergeEventSearchHits,
} from "../utils/eventSearchResults";

const hit = (sessionId: string, seq: number, score = 1) => ({
  sessionId,
  seq,
  type: "user/message",
  score,
});

describe("eventSearchResults 去重与分页合并", () => {
  it("partial 合并按 key 去重、按 score 降序并截断", () => {
    const merged = mergeEventSearchHits(
      [hit("s1", 1, 0.4), hit("s1", 2, 0.9)],
      [hit("s1", 1, 0.8), hit("s2", 3, 0.5)],
      2,
    );
    expect(merged.map((h) => `${h.sessionId}:${h.seq}`)).toEqual([
      "s1:2",
      "s1:1",
    ]);
    expect(merged.find((h) => h.sessionId === "s1" && h.seq === 1)?.score).toBe(
      0.8
    );
  });

  it("加载更多保持前序顺序并只追加未见 key", () => {
    const prev = [hit("s1", 1, 1), hit("s1", 2, 0.9)];
    const next = [hit("s1", 2, 0.9), hit("s1", 3, 0.8)];
    const appended = appendEventSearchHits(prev, next);
    expect(appended.map((h) => `${h.sessionId}:${h.seq}`)).toEqual([
      "s1:1",
      "s1:2",
      "s1:3",
    ]);
  });
});
