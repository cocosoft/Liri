/**
 * W6：反馈脱敏预览面板交互。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ExtensionFeedbackPreviewPanel from "../ExtensionFeedbackPreviewPanel";

describe("ExtensionFeedbackPreviewPanel（W6）", () => {
  it("提交备注与事件，展示脱敏预览；失败展示错误", async () => {
    const requestPreview = vi
      .fn()
      .mockResolvedValueOnce('{"note":"bug","events":[]}')
      .mockRejectedValueOnce(new Error("反馈预览生成失败"));
    render(
      <ExtensionFeedbackPreviewPanel
        events={[{ seq: 1 }]}
        requestPreview={requestPreview}
      />,
    );
    fireEvent.change(screen.getByLabelText("反馈备注"), {
      target: { value: "bug" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成脱敏反馈预览" }));
    expect(requestPreview).toHaveBeenCalledWith({
      events: [{ seq: 1 }],
      note: "bug",
    });
    expect(
      await screen.findByTestId("extension-feedback-preview-output"),
    ).toHaveTextContent('{"note":"bug","events":[]}');

    fireEvent.click(screen.getByRole("button", { name: "生成脱敏反馈预览" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "反馈预览生成失败",
    );
  });

  it("预览结果可复制到剪贴板并下载为 JSON", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectURL = vi.fn(() => "blob:feedback");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    render(
      <ExtensionFeedbackPreviewPanel
        events={[{ seq: 1 }]}
        requestPreview={vi.fn().mockResolvedValue('{"ok":true}')}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "生成脱敏反馈预览" }));
    fireEvent.click(await screen.findByRole("button", { name: "复制 JSON" }));
    expect(writeText).toHaveBeenCalledWith('{"ok":true}');
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已复制到剪贴板",
    );
    fireEvent.click(screen.getByRole("button", { name: "下载 JSON" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:feedback");
  });

  it("可将已预览的脱敏反馈保存到本机反馈箱", async () => {
    const requestPreview = vi.fn().mockResolvedValue('{"eventCount":1}');
    const requestSave = vi.fn().mockResolvedValue({ id: "ef_1" });
    render(
      <ExtensionFeedbackPreviewPanel
        events={[{ seq: 1 }]}
        requestPreview={requestPreview}
        requestSave={requestSave}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "生成脱敏反馈预览" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "保存到本机反馈箱" }),
    );
    expect(requestSave).toHaveBeenCalledWith({ events: [{ seq: 1 }] });
    expect(await screen.findByTestId("feedback-save-status")).toHaveTextContent(
      "ef_1",
    );
  });

  it("提供 sessionId 时请求宿主读取当前会话尾部事件", async () => {
    const requestPreview = vi.fn().mockResolvedValue('{"events":[{"seq":1}]}');
    render(
      <ExtensionFeedbackPreviewPanel
        sessionId="session-1"
        requestPreview={requestPreview}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "生成脱敏反馈预览" }));
    expect(requestPreview).toHaveBeenCalledWith({ sessionId: "session-1" });
    expect(
      await screen.findByTestId("extension-feedback-preview-output"),
    ).toHaveTextContent('{"events":[{"seq":1}]}');
  });
});
