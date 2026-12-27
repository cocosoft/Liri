import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import LogViewer from "../components/common/LogViewer";
import type { LogEntry } from "../types";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 56,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 56,
        size: 56,
      })),
    measureElement: () => {},
    scrollToIndex: vi.fn(),
  }),
}));

function makeLog(level: string, message: string): LogEntry {
  return {
    id: `log-${level}`,
    level: level as LogEntry["level"],
    message,
    timestamp: Date.parse("2026-12-26T10:00:00.000Z"),
    source: "logger",
    module: "test:logs",
  };
}

describe("LogViewer", () => {
  it("未知/未映射日志级别安全兜底显示，不抛异常", () => {
    render(
      <LogViewer
        logs={[makeLog("fatal", "fatal-line"), makeLog("trace", "trace-line")]}
      />,
    );

    expect(screen.getByText("FATAL")).toBeInTheDocument();
    expect(screen.getByText("TRACE")).toBeInTheDocument();
    expect(screen.getByText("fatal-line")).toBeInTheDocument();
    expect(screen.getByText("trace-line")).toBeInTheDocument();
  });

  it("搜索时高亮匹配并显示匹配计数", () => {
    render(
      <LogViewer
        logs={[makeLog("info", "token-err-token")]}
        searchQuery="token"
      />,
    );

    expect(screen.getByText("1 条匹配")).toBeInTheDocument();
    expect(screen.getAllByText("token")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "下一个" })).toBeInTheDocument();
  });

  it("受控 selectedLogId 打开详情，关闭时回调 null", () => {
    const onSelectLog = vi.fn();
    render(
      <LogViewer
        logs={[makeLog("info", "deep-link-log")]}
        selectedLogId="log-info"
        onSelectLog={onSelectLog}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onSelectLog).toHaveBeenCalledWith(null);
  });

  it("日志详情可跳转到 OTEL Trace", () => {
    const onOpenTraceInOtel = vi.fn();
    const tracedLog: LogEntry = {
      ...makeLog("error", "traced-log"),
      traceId: "trace-deep-1",
    };
    render(
      <LogViewer
        logs={[tracedLog]}
        selectedLogId="log-error"
        onSelectLog={vi.fn()}
        onOpenTraceInOtel={onOpenTraceInOtel}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "在 OTEL 中查看 Trace" }),
    );
    expect(onOpenTraceInOtel).toHaveBeenCalledWith("trace-deep-1");
  });

  it("F3 / Shift+F3 切换搜索匹配位置", () => {
    render(
      <LogViewer
        logs={[makeLog("info", "token-first"), makeLog("info", "token-second")]}
        searchQuery="token"
      />,
    );
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "F3" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "F3" });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "F3", shiftKey: true });
    expect(screen.getByText("2/2")).toBeInTheDocument();
  });

  it("复制失败时显示本地化失败反馈", async () => {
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
      value: vi.fn(() => false),
      configurable: true,
    });
    try {
      render(<LogViewer logs={[makeLog("info", "copy-fail-line")]} />);
      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      expect(
        await screen.findByRole("button", { name: "复制失败" }),
      ).toBeInTheDocument();
    } finally {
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

  it("Clipboard API 不可用时通过回退复制成功", async () => {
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
    try {
      render(<LogViewer logs={[makeLog("info", "copy-fallback-line")]} />);
      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      expect(
        await screen.findByRole("button", { name: "已复制" }),
      ).toBeInTheDocument();
    } finally {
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

  it("日志详情 JSON details 格式化展示并支持独立复制", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    try {
      const structuredLog: LogEntry = {
        ...makeLog("info", "structured-details"),
        details: JSON.stringify({ a: 1, nested: { b: 2 } }),
      };
      render(
        <LogViewer
          logs={[structuredLog]}
          selectedLogId="log-info"
          onSelectLog={vi.fn()}
        />,
      );
      const pre = document.querySelector("pre");
      expect(pre?.textContent).toContain('"a": 1');
      expect(pre?.textContent).toContain('"b": 2');
      expect(pre?.textContent).toContain("\n");

      fireEvent.click(screen.getByRole("button", { name: "复制详情" }));
      expect(
        await screen.findByRole("button", { name: "已复制" }),
      ).toBeInTheDocument();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        JSON.stringify({ a: 1, nested: { b: 2 } }, null, 2),
      );
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("日志详情非 JSON details 原样展示", () => {
    const plainLog: LogEntry = {
      ...makeLog("info", "plain-details"),
      details: "raw details text",
    };
    render(
      <LogViewer
        logs={[plainLog]}
        selectedLogId="log-info"
        onSelectLog={vi.fn()}
      />,
    );
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toBe("raw details text");
    expect(
      screen.getByRole("button", { name: "复制详情" }),
    ).toBeInTheDocument();
  });

  it("日志详情展示关联上下文并可跳转会话", () => {
    const onOpenSession = vi.fn();
    const sessionLog: LogEntry = {
      ...makeLog("info", "session-log"),
      details: JSON.stringify({
        sessionId: "sess-1",
        turn: 2,
        toolName: "bash",
        toolCallId: "tc-1",
      }),
    };
    render(
      <LogViewer
        logs={[sessionLog]}
        selectedLogId="log-info"
        onSelectLog={vi.fn()}
        onOpenSession={onOpenSession}
      />,
    );
    expect(screen.getByText("sess-1")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("bash")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "在会话中查看" }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-1");
  });
});
