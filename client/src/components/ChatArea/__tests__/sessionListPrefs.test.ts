/**
 * 会话列表筛选 / 分组偏好持久化（2026-12-07 收尾优化）。
 */
import { describe, expect, it } from "vitest";

import {
  readSessionFilter,
  readSessionGroupMode,
  readSessionSectionFilter,
  SESSION_FILTER_KEY,
  SESSION_GROUP_MODE_KEY,
  SESSION_SECTION_FILTER_KEY,
  writeSessionFilter,
  writeSessionGroupMode,
  writeSessionSectionFilter,
} from "../sessionListPrefs";

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("会话列表筛选偏好", () => {
  it("合法值原样读取，非法/缺失回 all", () => {
    expect(
      readSessionFilter(fakeStorage({ [SESSION_FILTER_KEY]: "approval" })),
    ).toBe("approval");
    expect(
      readSessionFilter(fakeStorage({ [SESSION_FILTER_KEY]: "bogus" })),
    ).toBe("all");
    expect(readSessionFilter(fakeStorage())).toBe("all");
  });

  it("写入后可读回", () => {
    const storage = fakeStorage();
    writeSessionFilter(storage, "abnormal");
    expect(readSessionFilter(storage)).toBe("abnormal");
  });
});

describe("会话列表分组偏好", () => {
  it("仅 project 生效，其余回 time", () => {
    expect(
      readSessionGroupMode(
        fakeStorage({ [SESSION_GROUP_MODE_KEY]: "project" }),
      ),
    ).toBe("project");
    expect(
      readSessionGroupMode(fakeStorage({ [SESSION_GROUP_MODE_KEY]: "bogus" })),
    ).toBe("time");
    expect(readSessionGroupMode(fakeStorage())).toBe("time");
    expect(
      readSessionGroupMode(
        fakeStorage({ [SESSION_GROUP_MODE_KEY]: "section" }),
      ),
    ).toBe("section");
  });

  it("写入后可读回", () => {
    const storage = fakeStorage();
    writeSessionGroupMode(storage, "project");
    expect(readSessionGroupMode(storage)).toBe("project");
    writeSessionGroupMode(storage, "section");
    expect(readSessionGroupMode(storage)).toBe("section");
  });
});

describe("会话分区筛选偏好", () => {
  it("合法分区名读取，空/超长回 all", () => {
    expect(
      readSessionSectionFilter(
        fakeStorage({ [SESSION_SECTION_FILTER_KEY]: " 工作 " }),
      ),
    ).toBe("工作");
    expect(
      readSessionSectionFilter(
        fakeStorage({ [SESSION_SECTION_FILTER_KEY]: "x".repeat(41) }),
      ),
    ).toBe("all");
    expect(readSessionSectionFilter(fakeStorage())).toBe("all");
  });

  it("写入空值归一为 all", () => {
    const storage = fakeStorage();
    writeSessionSectionFilter(storage, "学习");
    expect(readSessionSectionFilter(storage)).toBe("学习");
    writeSessionSectionFilter(storage, "   ");
    expect(readSessionSectionFilter(storage)).toBe("all");
  });
});
