// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CalendarAddDialog 保存结果回归：保存失败不关闭弹窗（保留输入），成功才关闭。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import CalendarAddDialog from "../CalendarAddDialog";

describe("CalendarAddDialog 保存与关闭行为", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("保存成功：提交本地时间转 ISO 数据并关闭弹窗", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={onClose}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "周会" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: "周会",
        start: new Date("2026-12-22T09:00").toISOString(),
        end: new Date("2026-12-22T10:00").toISOString(),
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("保存失败（onSave 返回 false）：不关闭弹窗且保留用户输入", async () => {
    const onSave = vi.fn().mockResolvedValue(false);
    const onClose = vi.fn();
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={onClose}
        onSave={onSave}
      />,
    );

    const input = screen.getByPlaceholderText("日程标题");
    fireEvent.change(input, { target: { value: "评审会" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("日程标题")).toHaveValue("评审会");
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
  });

  it("标题为空时保存按钮禁用", () => {
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });
});
