import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { FrontendLogsTab } from "../components/views/logs/FrontendLogsTab";
import { logStore } from "../utils/logStore";

describe("FrontendLogsTab 前端日志导出", () => {
  beforeEach(() => {
    logStore.clear();
    logStore.add("warn", "test:api", "hello export");
    logStore.add("info", "test:api", "hello other-level");
    logStore.add("warn", "test:other", "hello other-module");
  });

  afterEach(() => {
    logStore.clear();
    vi.restoreAllMocks();
  });

  it("条目复制成功/失败反馈", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExec = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => true),
      configurable: true,
    });
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs"]}>
        <FrontendLogsTab isDark={false} />
      </MemoryRouter>,
    );
    try {
      const copyButtons = screen.getAllByRole("button", { name: "复制" });
      fireEvent.click(copyButtons[0]!);
      expect(
        await screen.findByRole("button", { name: "已复制" }),
      ).toBeInTheDocument();
    } finally {
      unmount();
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
      if (originalExec) {
        Object.defineProperty(document, "execCommand", originalExec);
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it("导出当前筛选结果的 JSON 并清理下载资源", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    const createMock = vi.fn((_blob: Blob) => "blob:test");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    HTMLAnchorElement.prototype.click = vi.fn();
    try {
      const { unmount } = render(
        <MemoryRouter
          initialEntries={[
            "/logs?frontendLevel=warn&frontendModule=api&frontendQuery=hello&frontendStart=2000-01-01T00:00&frontendEnd=2100-01-01T00:00",
          ]}
        >
          <FrontendLogsTab isDark={false} />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole("button", { name: "导出 JSON" }));

      expect(createMock).toHaveBeenCalledTimes(1);
      const blob = createMock.mock.calls[0]?.[0] as unknown as Blob;
      const payload = JSON.parse(await blob.text()) as {
        exportedAt: string;
        filters: {
          level: string | null;
          module: string | null;
          search: string | null;
          startTime: string | null;
          endTime: string | null;
        };
        total: number;
        logs: Array<{ module: string; level: string; message: string }>;
      };
      expect(payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.filters).toEqual({
        level: "warn",
        module: "api",
        search: "hello",
        startTime: "2000-01-01T00:00",
        endTime: "2100-01-01T00:00",
      });
      expect(payload.total).toBe(1);
      expect(payload.logs).toHaveLength(1);
      expect(payload.logs[0]?.module).toBe("test:api");
      expect(payload.logs[0]?.level).toBe("warn");
      expect(payload.logs[0]?.message).toBe("hello export");
      expect(revokeMock).toHaveBeenCalledWith("blob:test");
      unmount();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

  it("非法 frontendLevel 回退 all 并显示全部日志", async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={["/logs?frontendLevel=verbose"]}>
        <FrontendLogsTab isDark={false} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("combobox")).toHaveValue("all");
    expect(screen.getByText("共 3 条日志")).toBeInTheDocument();
    expect(screen.getByText("hello other-level")).toBeInTheDocument();
    unmount();
  });

  it("按 URL 时间范围过滤并恢复输入值", async () => {
    const { unmount } = render(
      <MemoryRouter
        initialEntries={[
          "/logs?frontendStart=2000-01-01T00:00&frontendEnd=2100-01-01T00:00",
        ]}
      >
        <FrontendLogsTab isDark={false} />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText("开始时间")).toHaveValue("2000-01-01T00:00");
    expect(screen.getByLabelText("结束时间")).toHaveValue("2100-01-01T00:00");
    expect(screen.getByText("共 3 条日志")).toBeInTheDocument();
    expect(screen.getByTestId("frontend-level-count-warn")).toHaveTextContent(
      "2",
    );
    expect(screen.getByTestId("frontend-level-count-info")).toHaveTextContent(
      "1",
    );
    expect(screen.getByTestId("frontend-level-count-debug")).toHaveTextContent(
      "0",
    );
    unmount();

    const narrowed = render(
      <MemoryRouter
        initialEntries={[
          "/logs?frontendStart=2099-01-01T00:00&frontendEnd=2099-01-02T00:00",
        ]}
      >
        <FrontendLogsTab isDark={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText("共 0 条日志")).toBeInTheDocument();
    expect(screen.getByText("暂无前端日志")).toBeInTheDocument();
    for (const level of ["debug", "info", "warn", "error"]) {
      expect(
        screen.getByTestId(`frontend-level-count-${level}`),
      ).toHaveTextContent("0");
    }
    narrowed.unmount();
  });
});
