import { describe, expect, it } from "vitest";
import { loadStoredJson, saveStoredJson } from "../mediaOptionStorage";

describe("mediaOptionStorage", () => {
  it("读写 JSON，损坏数据回退 null", () => {
    const key = "liri.vision.test.options";
    localStorage.removeItem(key);
    saveStoredJson(key, { mode: "summary", maxFrames: 5 });
    expect(loadStoredJson<{ mode: string }>(key)).toEqual({
      mode: "summary",
      maxFrames: 5,
    });
    localStorage.setItem(key, "{broken");
    expect(loadStoredJson(key)).toBeNull();
    localStorage.removeItem(key);
  });
});
