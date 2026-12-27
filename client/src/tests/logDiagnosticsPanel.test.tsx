import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { LogDiagnosticsPanel } from "../components/common/LogDiagnosticsPanel";
import type { LogDiagnostics } from "../services/monitorService";

function diagnostics(): LogDiagnostics {
  return {
    logsDir: "/tmp/logs",
    files: [{ name: "app.log", size: 100, mtimeMs: 1 }],
    totalBytes: 100,
    rotatedCount: 0,
    retention: {
      maxRotatedLogs: 10,
      maxFileSizeBytes: 10 * 1024 * 1024,
      maxTotalBytes: 100 * 1024 * 1024,
      retentionDays: 14,
    },
    diagnostic: {
      timestamp: Date.parse("2026-12-27T00:00:00.000Z"),
      overall: "degraded",
      checks: [
        {
          name: "日志文件存在",
          status: "pass",
          message: "日志文件存在",
        },
        {
          name: "错误率",
          status: "fail",
          message: "错误过多",
        },
      ],
      stats: {
        totalLines: 10,
        errorCount: 2,
        warnCount: 1,
        infoCount: 7,
        oldestEntry: 1,
        newestEntry: 2,
      },
    },
  };
}

describe("LogDiagnosticsPanel", () => {
  it("展示摘要与保留策略，并可展开/收起检查项", () => {
    render(
      <LogDiagnosticsPanel
        diagnostics={diagnostics()}
        loading={false}
        error={null}
        isDark={false}
        cleaning={false}
        onRefresh={vi.fn()}
        onCleanup={vi.fn()}
      />,
    );

    expect(screen.getByText("日志诊断")).toBeInTheDocument();
    expect(screen.getByText("降级")).toBeInTheDocument();
    expect(screen.getByText(/保留策略：单文件 10.0 MB/)).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "检查项（2）" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("错误过多")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("通过")).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByText("错误过多")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.queryByText("错误过多")).not.toBeInTheDocument();
  });

  it("错误态显示错误信息，清理/刷新回调可用", () => {
    const onRefresh = vi.fn();
    const onCleanup = vi.fn();
    render(
      <LogDiagnosticsPanel
        diagnostics={null}
        loading={false}
        error="日志诊断数据不可用（后端版本可能较旧）"
        isDark={false}
        cleaning={false}
        onRefresh={onRefresh}
        onCleanup={onCleanup}
      />,
    );

    expect(
      screen.getByText("日志诊断数据不可用（后端版本可能较旧）"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清理过期轮转日志" }));
    expect(onCleanup).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
