import { describe, expect, it } from "vitest";
import { normalizeToolResultImages } from "../toolResultImages";

describe("normalizeToolResultImages", () => {
  it("过滤非法项并保留图片元信息", () => {
    expect(
      normalizeToolResultImages([
        {
          path: "/tmp/a.png",
          mimeType: "image/png",
          width: 10,
          height: 20,
        },
        { path: "  " },
        null,
        { mimeType: "image/png" },
      ]),
    ).toEqual([
      { path: "/tmp/a.png", mimeType: "image/png", width: 10, height: 20 },
    ]);
  });

  it("非数组/空数组返回 undefined", () => {
    expect(normalizeToolResultImages(undefined)).toBeUndefined();
    expect(normalizeToolResultImages([])).toBeUndefined();
    expect(normalizeToolResultImages("x")).toBeUndefined();
  });
});
