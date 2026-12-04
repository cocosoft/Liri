// P2-2（2026-12-04）回归锁：项目列表/头部的可访问性与安全操作入口。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const LIST_SRC = readFileSync(
  resolve(__dirname, "../components/projects/ProjectListPanel.tsx"),
  "utf-8",
);
const HEADER_SRC = readFileSync(
  resolve(__dirname, "../components/projects/ProjectHeader.tsx"),
  "utf-8",
);

describe("ProjectListPanel 可访问性锚点", () => {
  it("⋮ 是独立按钮并带 aria-label / aria-haspopup", () => {
    expect(LIST_SRC).toContain(
      'aria-label={t("projects.moreActionsFor", { name: displayName })}',
    );
    expect(LIST_SRC).toContain('aria-haspopup="menu"');
    expect(LIST_SRC).toContain('aria-expanded={contextMenuId === p.id}');
  });

  it("项目标题带 title 且支持两行展示", () => {
    expect(LIST_SRC).toContain("title={displayName}");
    expect(LIST_SRC).toContain("line-clamp-2 break-words");
  });

  it("不再使用 button 内嵌 span[role=button] 的旧结构", () => {
    expect(LIST_SRC).not.toContain('role="button"');
  });
});

describe("ProjectHeader 可访问性与菜单语义", () => {
  it("搜索/右栏开关/操作菜单均为带 label 的按钮", () => {
    expect(HEADER_SRC).toContain('aria-label={t("common.search")}');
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
