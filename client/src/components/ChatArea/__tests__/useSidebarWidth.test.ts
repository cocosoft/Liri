/**
 * 侧栏宽度钳制与持久化（2026-12-07 P2-2）。
 */
import { describe, expect, it } from "vitest";

import {
  clampSidebarWidth,
  readSidebarWidth,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
} from "../useSidebarWidth";

function fakeStorage(value: string | null): Pick<Storage, "getItem"> {
  return { getItem: () => value };
}

describe("clampSidebarWidth", () => {
  it("越界钳制到 220–320，非法值回默认", () => {
    expect(clampSidebarWidth(100)).toBe(SIDEBAR_WIDTH_MIN);
    expect(clampSidebarWidth(500)).toBe(SIDEBAR_WIDTH_MAX);
    expect(clampSidebarWidth(268.4)).toBe(268);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_WIDTH_DEFAULT);
  });
});

describe("readSidebarWidth", () => {
  it("缺失回默认，存量值同样钳制", () => {
    expect(readSidebarWidth(fakeStorage(null))).toBe(SIDEBAR_WIDTH_DEFAULT);
    expect(readSidebarWidth(fakeStorage("300"))).toBe(300);
    expect(readSidebarWidth(fakeStorage("9999"))).toBe(SIDEBAR_WIDTH_MAX);
    expect(readSidebarWidth(fakeStorage("not-a-number"))).toBe(
      SIDEBAR_WIDTH_DEFAULT,
    );
  });
});
