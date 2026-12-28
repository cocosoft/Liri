/**
 * Phase 4.2：归档活跃会话确认对话框（停止并归档 / 取消）。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ProjectArchiveGuardDialog } from "../ProjectArchiveGuardDialog";

describe("ProjectArchiveGuardDialog", () => {
  it("展示活跃数量并触发确认/取消回调", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ProjectArchiveGuardDialog
        open
        projectName="项目甲"
        activeSessionCount={2}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByText("projects.archiveGuardTitle")).toBeTruthy();
    expect(screen.getByText("项目甲")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();

    fireEvent.click(screen.getByText("projects.stopAndArchive"));
    expect(onConfirm).toHaveBeenCalled();
    fireEvent.click(screen.getByText("projects.cancel"));
    expect(onCancel).toHaveBeenCalled();
  });

  it("展示进行中的编排任务数量", () => {
    render(
      <ProjectArchiveGuardDialog
        open
        projectName="项目甲"
        activeSessionCount={1}
        activeTaskCount={2}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText("projects.archiveGuardTasks")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("open=false 时不渲染", () => {
    const { container } = render(
      <ProjectArchiveGuardDialog
        open={false}
        projectName="项目甲"
        activeSessionCount={0}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
