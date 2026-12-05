// P2-2（2026-12-04）回归锁：项目头部的可访问性与安全操作入口。
//
// 2026-12-05（用户裁定）：项目列表左栏移除（项目改为模块首页平铺），
// 本文件保留 `ProjectHeader` 的锚点检查。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const HEADER_SRC = readFileSync(
  resolve(__dirname, "../components/projects/ProjectHeader.tsx"),
  "utf-8",
);

describe("ProjectHeader 可访问性与菜单语义", () => {
  it("返回/右栏开关/操作菜单均为带 label 的按钮", () => {
    expect(HEADER_SRC).toContain(
      'aria-label={t("projects.backToProjects")}',
    );
    expect(HEADER_SRC).toContain("aria-pressed={rightPanelOpen}");
    expect(HEADER_SRC).toContain('aria-haspopup="menu"');
  });

  it("头部 ⋮ 只打开操作菜单，不直接进入删除确认", () => {
    expect(HEADER_SRC).toContain("<ProjectActionsMenu");
    expect(HEADER_SRC).not.toContain("setShowDeleteConfirm");
  });

  it("标题支持两行展示", () => {
    expect(HEADER_SRC).toContain("line-clamp-2 break-words");
  });
});
