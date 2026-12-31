import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightOfficeFocusElement } from "../officeFocusHighlight";

describe("highlightOfficeFocusElement", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("添加高亮类并在超时后移除，重复调用重置计时", () => {
    vi.useFakeTimers();
    const element = document.createElement("div");
    highlightOfficeFocusElement(element, 1000);
    expect(element.classList.contains("office-focus-highlight")).toBe(true);
    vi.advanceTimersByTime(600);
    highlightOfficeFocusElement(element, 1000);
    expect(element.classList.contains("office-focus-highlight")).toBe(true);
    vi.advanceTimersByTime(600);
    expect(element.classList.contains("office-focus-highlight")).toBe(true);
    vi.advanceTimersByTime(500);
    expect(element.classList.contains("office-focus-highlight")).toBe(false);
  });

  it("空元素安全忽略", () => {
    expect(() => highlightOfficeFocusElement(null)).not.toThrow();
  });
});
