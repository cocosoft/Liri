import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { formatDateKeyInTimeZone } from "../utils/format";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.search}</div>;
}

vi.mock("../stores/configStore", () => ({
  useConfigStore: <T,>(selector: (state: { config: { theme: string } }) => T) =>
    selector({ config: { theme: "light" } }),
}));

vi.mock("../services/monitorService", () => ({
  monitorService: {
    getLogs: vi.fn().mockResolvedValue({ logs: [], total: 0 }),
    streamLogs: vi.fn().mockResolvedValue({ abort: vi.fn() }),
    getLogDiagnostics: vi.fn().mockResolvedValue({
      logsDir: "/tmp/logs",
      files: [],
      totalBytes: 0,
      rotatedCount: 0,
      retention: { maxRotatedLogs: 10, maxFileSizeBytes: 10 * 1024 * 1024 },
      diagnostic: {
        timestamp: Date.now(),
        overall: "healthy",
        checks: [],
        stats: {
          totalLines: 0,
          errorCount: 0,
          warnCount: 0,
          infoCount: 0,
          oldestEntry: 0,
          newestEntry: 0,
        },
      },
    }),
    cleanupLogs: vi.fn().mockResolvedValue({
      deleted: 0,
      files: [],
      bytesFreed: 0,
    }),
    getRunLogs: vi.fn().mockResolvedValue({
      date: "2026-12-26",
      entries: [],
      total: 0,
      offset: 0,
      limit: 100,
      hasMore: false,
    }),
    getSessions: vi.fn().mockResolvedValue({ sessions: [], total: 0 }),
    getSessionDetail: vi.fn(),
    exportLogs: vi.fn(),
  },
}));

vi.mock("../services/configService", () => ({
  configService: {
    get: vi.fn().mockResolvedValue(false),
    set: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../components/common/LogViewer", () => ({
  default: () => <div data-testid="system-log-viewer" />,
}));

vi.mock("../components/common/OTELTraceViewer", () => ({
  OTELTraceViewer: () => <div data-testid="otel-trace-viewer" />,
}));

vi.mock("../components/common/OTELSpanViewer", () => ({
  OTELSpanViewer: () => <div data-testid="otel-span-viewer" />,
}));

vi.mock("../components/views/SecurityDashboard", () => ({
  default: () => <div data-testid="security-dashboard" />,
}));

import LogViewerPage from "../components/views/LogViewerPage";

describe("LogViewerPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses a scrollable page root and keeps OTEL content inside the content container", async () => {
    const { container } = render(
      <MemoryRouter>
        <LogViewerPage />
      </MemoryRouter>,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveClass("overflow-y-auto");
    expect(root).not.toHaveClass("overflow-hidden");

    const content = root.firstElementChild as HTMLElement;
    fireEvent.click(screen.getByRole("button", { name: "OTEL 追踪" }));

    const otelViewer = await screen.findByTestId("otel-trace-viewer");
    expect(otelViewer).toBeInTheDocument();
    expect(content.contains(otelViewer)).toBe(true);
    await waitFor(() => expect(root).toBeInTheDocument());
  });

  it("run-logs Tab 按 URL 深链加载并展示运行日志", async () => {
    const { monitorService } = await import("../services/monitorService");
    vi.mocked(monitorService.getRunLogs).mockResolvedValueOnce({
      date: "2026-12-26",
      entries: [
        {
          runId: "run-1",
          sessionId: "sess-1",
          type: "step",
          prompt: "run prompt",
          startedAt: "2026-12-26T10:00:00.000Z",
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      hasMore: false,
    });

    render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 50, offset: 0 }),
      );
    });
    expect(await screen.findByText("run prompt")).toBeInTheDocument();
    expect(screen.getByText("sess-1")).toBeInTheDocument();
  });

  it("前端日志筛选从 URL 恢复并在变更时写回 URL", async () => {
    render(
      <MemoryRouter
        initialEntries={[
          "/logs?tab=frontend&frontendLevel=warn&frontendModule=api&frontendQuery=boom",
        ]}
      >
        <LogViewerPage />
        <LocationProbe />
      </MemoryRouter>,
    );

    const levelSelect = await screen.findByRole("combobox");
    await waitFor(() => expect(levelSelect).toHaveValue("warn"));
    expect(screen.getByDisplayValue("api")).toBeInTheDocument();
    expect(screen.getByDisplayValue("boom")).toBeInTheDocument();

    fireEvent.change(levelSelect, {
      target: { value: "error" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toContain(
        "frontendLevel=error",
      ),
    );
  });

  it("LLM 会话搜索从 URL 深链恢复并传给 getSessions", async () => {
    const { monitorService } = await import("../services/monitorService");
    render(
      <MemoryRouter initialEntries={["/logs?tab=sessions&sessionSearch=alpha"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(vi.mocked(monitorService.getSessions)).toHaveBeenCalledWith(
        expect.objectContaining({ search: "alpha" }),
      ),
    );
  });

  it("运行日志 date/sessionId 从 URL 深链恢复", async () => {
    const { monitorService } = await import("../services/monitorService");
    render(
      <MemoryRouter
        initialEntries={[
          "/logs?tab=runlogs&runDate=2026-12-26&runSession=sess-1",
        ]}
      >
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
        expect.objectContaining({
          date: "2026-12-26",
          sessionId: "sess-1",
        }),
      ),
    );
  });

  it("运行日志默认日期按应用时区（Asia/Shanghai）而不是 UTC", async () => {
    const { monitorService } = await import("../services/monitorService");
    const expected = formatDateKeyInTimeZone(new Date(), "Asia/Shanghai");
    render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
        expect.objectContaining({ date: expected }),
      ),
    );
  });

  it("前端日志 Tab 正常渲染且不触发无限更新", async () => {
    render(
      <MemoryRouter initialEntries={["/logs?tab=frontend"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByPlaceholderText(/搜索/)).toBeInTheDocument(),
    );
    expect(screen.queryByText("页面发生错误")).not.toBeInTheDocument();
  });

  it("运行日志会话过滤输入防抖：连续输入只触发一次查询", async () => {
    const { monitorService } = await import("../services/monitorService");
    render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledTimes(1),
    );
    vi.mocked(monitorService.getRunLogs).mockClear();
    const input = screen.getByPlaceholderText("按会话 ID 过滤...");
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ab" } });
    fireEvent.change(input, { target: { value: "abc" } });

    await waitFor(
      () => expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalled(),
      { timeout: 1500 },
    );
    expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(monitorService.getRunLogs)).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "abc" }),
    );
  });

  it("运行日志接口 404 时提示后端不支持而非误报空日志", async () => {
    const { monitorService } = await import("../services/monitorService");
    vi.mocked(monitorService.getRunLogs).mockRejectedValueOnce({
      status: 404,
      message: "Not found",
    });
    render(
      <MemoryRouter initialEntries={["/logs?tab=runlogs"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(
        screen.getByText(/当前后端不支持运行日志查询/),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("该日期没有运行日志")).not.toBeInTheDocument();
  });

  it("诊断接口返回旧/异常结构时不崩溃并提示不可用", async () => {
    const { monitorService } = await import("../services/monitorService");
    vi.mocked(monitorService.getLogDiagnostics).mockResolvedValueOnce({
      logs: [],
      total: 0,
    } as never);
    render(
      <MemoryRouter initialEntries={["/logs"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(
        screen.getByText("日志诊断数据不可用（后端版本可能较旧）"),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("页面发生错误")).not.toBeInTheDocument();
  });

  it("LLM 会话 Tab 支持搜索并传给 getSessions", async () => {
    const { monitorService } = await import("../services/monitorService");
    render(
      <MemoryRouter initialEntries={["/logs?tab=sessions"]}>
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(vi.mocked(monitorService.getSessions)).toHaveBeenCalled(),
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "alpha-model" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(vi.mocked(monitorService.getSessions)).toHaveBeenCalledWith(
        expect.objectContaining({ search: "alpha-model" }),
      ),
    );
  });

  it("从 URL 读取 Tab/级别/来源/搜索/Trace 深链并传给查询与实时流", async () => {
    const { monitorService } = await import("../services/monitorService");

    render(
      <MemoryRouter
        initialEntries={[
          "/logs?tab=logs&level=error&source=logger&q=token&traceId=trace-abc",
        ]}
      >
        <LogViewerPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(vi.mocked(monitorService.getLogs)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          source: "logger",
          search: "token",
          traceId: "trace-abc",
        }),
      );
    });
    await waitFor(() => {
      expect(vi.mocked(monitorService.streamLogs)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          source: "logger",
          search: "token",
          traceId: "trace-abc",
        }),
        expect.any(Object),
      );
    });
  });
});
