// P2-1（2026-12-04）回归锁：项目搜索纯函数（名称 / 拼音 / 会话标题命中）。
import { describe, expect, it } from "vitest";

import {
  buildProjectSearchHits,
  isPinyinQuery,
  toPinyinInitials,
} from "../projectSearch";

const projects = [
  { id: "p1", name: "请继续测试" },
  { id: "p2", name: "Alpha" },
];

const sessions = [
  { id: "s1", projectId: "p2", workspaceId: "p2", title: "请继续对话" },
];

describe("projectSearch", () => {
  it("拼音首字母与查询判定", () => {
    expect(toPinyinInitials("请继续")).toBe("qjx");
    expect(isPinyinQuery("qjx")).toBe(true);
    expect(isPinyinQuery("q1")).toBe(false);
  });

  it("名称命中（含拼音）", () => {
    const hits = buildProjectSearchHits(projects, sessions, "qjx");
    expect(hits.has("p1")).toBe(true);
  });

  it("仅会话标题命中时返回 sessionTitle", () => {
    const hits = buildProjectSearchHits(projects, sessions, "qjx");
    expect(hits.get("p2")?.sessionTitle).toBe("请继续对话");
  });

  it("英文名称命中不附带 sessionTitle", () => {
    const hits = buildProjectSearchHits(projects, sessions, "alpha");
    expect(hits.get("p2")).toEqual({ sessionTitle: undefined });
  });

  it("空查询返回空索引", () => {
    expect(buildProjectSearchHits(projects, sessions, "   ").size).toBe(0);
  });
});
