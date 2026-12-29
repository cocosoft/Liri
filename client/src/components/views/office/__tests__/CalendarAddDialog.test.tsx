// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CalendarAddDialog 保存结果回归：保存失败不关闭弹窗（保留输入），成功才关闭。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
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
        reminderMinutes: [15],
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("选择不提醒：提交 reminderMinutes 为空数组", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "无提醒日程" },
    });
    fireEvent.click(screen.getByTestId("calendar-reminder-none"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ reminderMinutes: [] }),
    );
  });

  it("仅空白标题：保存按钮禁用且不提交", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "   " },
    });
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("开始时间为空：点击保存提示无效时间且不提交", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "缺开始时间" },
    });
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(screen.getByText("请输入有效的时间")).toBeInTheDocument(),
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it("结束早于开始：阻止保存并提示，修正后可保存", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "时间冲突" },
    });
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-12-22T10:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-12-22T09:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(screen.getByText("结束时间不能早于开始时间")).toBeInTheDocument(),
    );
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-12-22T11:00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("编辑 overdue 日程：状态下拉回显超时并可保持/修改", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        onClose={vi.fn()}
        onSave={onSave}
        initialData={{
          summary: "逾期任务",
          start: "2026-12-22T09:00",
          end: "2026-12-22T10:00",
          status: "overdue",
        }}
      />,
    );

    const statusSelect = screen.getByLabelText("状态");
    expect(statusSelect).toHaveValue("overdue");
    expect(screen.getByRole("option", { name: "超时" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ status: "overdue" }),
    );

    fireEvent.change(statusSelect, { target: { value: "completed" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "completed" }),
    );
  });

  it("编辑：回显已有提醒并可修改", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        onClose={vi.fn()}
        onSave={onSave}
        initialData={{
          summary: "评审会",
          start: "2026-12-22T09:00",
          end: "2026-12-22T10:00",
          reminderMinutes: [30],
        }}
      />,
    );

    expect(screen.getByTestId("calendar-reminder-30")).toBeChecked();
    fireEvent.click(screen.getByTestId("calendar-reminder-30"));
    fireEvent.click(screen.getByTestId("calendar-reminder-60"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ reminderMinutes: [60] }),
    );
  });

  it("多提醒：勾选多个 + 自定义去重 + 非法值忽略", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        defaultDate="2026-12-22"
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("日程标题"), {
      target: { value: "多提醒" },
    });
    fireEvent.click(screen.getByTestId("calendar-reminder-5"));
    fireEvent.click(screen.getByTestId("calendar-reminder-30"));
    const custom = screen.getByTestId("calendar-reminder-custom-input");
    fireEvent.change(custom, { target: { value: "0" } });
    fireEvent.click(screen.getByTestId("calendar-reminder-custom-add"));
    fireEvent.change(custom, { target: { value: "1.5" } });
    fireEvent.click(screen.getByTestId("calendar-reminder-custom-add"));
    fireEvent.change(custom, { target: { value: "7" } });
    fireEvent.click(screen.getByTestId("calendar-reminder-custom-add"));
    fireEvent.change(custom, { target: { value: "7" } });
    fireEvent.click(screen.getByTestId("calendar-reminder-custom-add"));
    fireEvent.change(custom, { target: { value: "15" } });
    fireEvent.click(screen.getByTestId("calendar-reminder-custom-add"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ reminderMinutes: [5, 7, 15, 30] }),
    );
  });

  it("编辑多提醒回显并支持移除全部为 []", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    render(
      <CalendarAddDialog
        open
        onClose={vi.fn()}
        onSave={onSave}
        initialData={{
          summary: "多提醒编辑",
          start: "2026-12-22T09:00",
          end: "2026-12-22T10:00",
          reminderMinutes: [30, 1440],
        }}
      />,
    );
    expect(screen.getByTestId("calendar-reminder-30")).toBeChecked();
    expect(screen.getByTestId("calendar-reminder-1440")).toBeChecked();
    fireEvent.click(screen.getByTestId("calendar-reminder-none"));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ reminderMinutes: [] }),
    );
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
