// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CreateDocModal 交互回归：文档状态检查、创建成功跳转、创建失败提示（不静默、不关闭）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const navigateMock = vi.hoisted(() => vi.fn());
vi.mock("react-router-dom", () => ({
  useNavigate: () => navigateMock,
}));

const getDocStatusMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeService", () => ({
  officeService: { getDocStatus: getDocStatusMock },
}));

const sendMessageMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../stores/chat", () => ({
  useChatStore: {
    getState: () => ({ sendMessage: sendMessageMock }),
  },
}));

import CreateDocModal from "../CreateDocModal";

function readyStatus(status: "full" | "degraded" = "full") {
  return {
    ok: true,
    data: { data: { status, templates: ["weekly-report"] } },
  };
}

describe("CreateDocModal 状态检查与创建错误提示", () => {
  beforeEach(() => {
    navigateMock.mockReset();
    getDocStatusMock.mockReset();
    sendMessageMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("状态就绪后点击创建：调用 sendMessage、关闭弹窗并跳转 /chat", async () => {
    getDocStatusMock.mockResolvedValue(readyStatus());
    sendMessageMock.mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<CreateDocModal onClose={onClose} />);

    const btn = await screen.findByRole("button", { name: "创建文档" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });
    expect(typeof sendMessageMock.mock.calls[0][0]).toBe("string");
    expect(onClose).toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith("/chat");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("创建失败：显示错误提示、不关闭不跳转、按钮恢复可点", async () => {
    getDocStatusMock.mockResolvedValue(readyStatus());
    sendMessageMock.mockRejectedValue(new Error("boom"));
    const onClose = vi.fn();
    render(<CreateDocModal onClose={onClose} />);

    const btn = await screen.findByRole("button", { name: "创建文档" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("创建失败");
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "创建文档" })).not.toBeDisabled();
  });

  it("文档模块状态异常：显示未就绪提示", async () => {
    getDocStatusMock.mockResolvedValue({ ok: true, data: { data: {} } });
    render(<CreateDocModal onClose={vi.fn()} />);

    expect(
      await screen.findByText("文档模块未就绪"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建文档" })).toBeNull();
  });
});
