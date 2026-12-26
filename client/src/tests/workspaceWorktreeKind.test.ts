import { describe, expect, it } from "vitest";
import { resolveWorkspaceWorktreeKind } from "@/utils/worktreeKind";

const worktrees = [
  { path: "E:\\repo", isMain: true },
  { path: "E:\\repo-wt", isMain: false },
];

describe("resolveWorkspaceWorktreeKind", () => {
  it("主工作树路径 ⇒ local（兼容尾斜杠/大小写）", () => {
    expect(resolveWorkspaceWorktreeKind("E:/repo/", worktrees)).toBe("local");
    expect(resolveWorkspaceWorktreeKind("e:\\REPO", worktrees)).toBe("local");
  });

  it("linked worktree 路径 ⇒ worktree；其它路径 ⇒ null", () => {
    expect(resolveWorkspaceWorktreeKind("E:\\repo-wt", worktrees)).toBe(
      "worktree",
    );
    expect(resolveWorkspaceWorktreeKind("E:\\other", worktrees)).toBeNull();
  });
});
