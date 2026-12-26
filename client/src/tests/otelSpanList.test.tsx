import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SpanList } from "../components/common/OTELTraceViewer/SpanList";
import type { SanitizedSpan } from "../components/common/OTELTraceViewer/utils";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 28,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 28,
        size: 28,
      })),
    measureElement: () => {},
  }),
}));

function span(overrides: Partial<SanitizedSpan>): SanitizedSpan {
  return {
    id: "span",
    traceId: "trace-1",
    name: "span",
    startTime: 1000,
    endTime: 1100,
    durationMs: 100,
    status: "ok",
    ...overrides,
  } as SanitizedSpan;
}

describe("OTEL SpanList 树虚拟化", () => {
  it("父子 Span 每个只渲染一次，折叠父行后隐藏子行", () => {
    const spans = [
      span({ id: "parent", name: "parent-span", spanKind: "server" }),
      span({
        id: "child",
        parentSpanId: "parent",
        name: "child-span",
        startTime: 1010,
        endTime: 1050,
        durationMs: 40,
      }),
    ];

    render(
      <SpanList
        spans={spans}
        viewMode="tree"
        isDark={false}
        onSpanClick={() => {}}
      />,
    );

    expect(screen.getAllByText("parent-span")).toHaveLength(1);
    expect(screen.getAllByText("child-span")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "▾" }));
    expect(screen.getByText("parent-span")).toBeInTheDocument();
    expect(screen.queryByText("child-span")).not.toBeInTheDocument();
  });

  it("搜索命中子 Span 的错误信息时只高亮子行", () => {
    const spans = [
      span({ id: "parent", name: "parent-span" }),
      span({
        id: "child",
        parentSpanId: "parent",
        name: "child-span",
        errorMessage: "boom-error",
        status: "error",
      }),
    ];

    render(
      <SpanList
        spans={spans}
        viewMode="tree"
        isDark={false}
        searchQuery="boom-error"
        onSpanClick={() => {}}
      />,
    );

    const childName = screen.getByText("child-span");
    const parentName = screen.getByText("parent-span");
    expect(childName.className).toContain("underline");
    expect(parentName.className).not.toContain("underline");
  });
});
