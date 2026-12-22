// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { resolvePptxKeyAction } from "../pptxKeyNav";

describe("resolvePptxKeyAction（PPTX 键盘翻页）", () => {
  it("普通预览仅左右/Home/End 生效", () => {
    expect(resolvePptxKeyAction("ArrowLeft", false)).toBe("prev");
    expect(resolvePptxKeyAction("ArrowRight", false)).toBe("next");
    expect(resolvePptxKeyAction("Home", false)).toBe("first");
    expect(resolvePptxKeyAction("End", false)).toBe("last");
    expect(resolvePptxKeyAction(" ", false)).toBeNull();
    expect(resolvePptxKeyAction("PageDown", false)).toBeNull();
    expect(resolvePptxKeyAction("ArrowUp", false)).toBeNull();
  });

  it("全屏放映支持演示习惯键位", () => {
    expect(resolvePptxKeyAction(" ", true)).toBe("next");
    expect(resolvePptxKeyAction("Spacebar", true)).toBe("next");
    expect(resolvePptxKeyAction("PageDown", true)).toBe("next");
    expect(resolvePptxKeyAction("ArrowDown", true)).toBe("next");
    expect(resolvePptxKeyAction("Enter", true)).toBe("next");
    expect(resolvePptxKeyAction("PageUp", true)).toBe("prev");
    expect(resolvePptxKeyAction("ArrowUp", true)).toBe("prev");
    expect(resolvePptxKeyAction("Backspace", true)).toBe("prev");
    expect(resolvePptxKeyAction("a", true)).toBeNull();
  });
});
