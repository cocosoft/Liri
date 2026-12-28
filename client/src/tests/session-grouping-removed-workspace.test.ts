/**
 * Phase 0.D：工作区被移除后，其历史会话在侧栏分组中落入「未分组」，
 * 不再以已删除的 workspaceId 前 8 位作为幽灵分组标题。
 */
import { describe, expect, it } from "vitest";
import { resolveSessionGroupingWorkspaceId } from "../stores/selectors";

describe("resolveSessionGroupingWorkspaceId", () => {
  it("工作区仍存在 ⇒ 保留原分组 id", () => {
    expect(resolveSessionGroupingWorkspaceId("proj_a", { proj_a: {} })).toBe(
      "proj_a",
    );
  });

  it("工作区已不在 worktrees ⇒ null（由调用方归入 ungrouped）", () => {
    expect(
      resolveSessionGroupingWorkspaceId("proj_removed", { chat: {}, proj_b: {} }),
    ).toBeNull();
  });

  it("空 / 空白 workspaceId ⇒ null", () => {
    expect(resolveSessionGroupingWorkspaceId("", { chat: {} })).toBeNull();
    expect(resolveSessionGroupingWorkspaceId("   ", { chat: {} })).toBeNull();
    expect(resolveSessionGroupingWorkspaceId(undefined, { chat: {} })).toBeNull();
  });
});
