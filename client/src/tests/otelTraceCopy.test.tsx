import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TraceCard } from "../components/common/OTELTraceViewer/TraceCard";
import { SpanDetailDrawer } from "../components/common/OTELTraceViewer/SpanDetailDrawer";
import type { SanitizedSpan } from "../components/common/OTELTraceViewer/utils";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const originalExecCommand = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  }
  if (originalExecCommand) {
    Object.defineProperty(document, "execCommand", originalExecCommand);
  } else {
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  }
});

function makeSpan(): SanitizedSpan {
  return {
    id: "span-1",
    traceId: "trace-abcdef123456",
    name: "http.get",
    startTime: 1000,
    endTime: 1100,
    durationMs: 100,
    status: "ok",
    attributes: {},
  };
}

function setFallbackCopy(ok: boolean) {
  Object.defineProperty(navigator, "clipboard", {
    value: undefined,
    configurable: true,
  });
  Object.defineProperty(document, "execCommand", {
    value: vi.fn(() => ok),
    configurable: true,
  });
}

describe("OTEL 复制统一", () => {
  it("TraceCard TraceId 为可访问按钮，Clipboard 不可用时回退复制并反馈", async () => {
    setFallbackCopy(true);
    const span = makeSpan();
    render(
      <TraceCard
        trace={{
          traceId: span.traceId,
          spans: [span],
          totalDurationMs: 100,
          status: "ok",
          hasOrphans: false,
          moduleLabel: "HTTP",
          earliestTime: 1000,
          latestTime: 1100,
          errorCount: 0,
        }}
        expanded={false}
        onToggle={vi.fn()}
        searchQuery=""
        viewMode="tree"
        onSpanClick={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "点击复制 TraceId" });
    fireEvent.click(trigger);
    expect(
      await screen.findByRole("button", { name: "已复制" }),
    ).toBeInTheDocument();
    expect(document.execCommand).toHaveBeenCalledWith("copy");
  });

  it("SpanDetailDrawer 复制失败时显示失败反馈", async () => {
    setFallbackCopy(false);
    render(
      <SpanDetailDrawer span={makeSpan()} isDark={false} onClose={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制 JSON" }));
    expect(
      await screen.findByRole("button", { name: "复制失败" }),
    ).toBeInTheDocument();
  });
});
