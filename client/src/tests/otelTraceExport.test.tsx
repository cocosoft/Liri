import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const now = Date.now();

vi.mock("../stores/configStore", () => ({
  useConfigStore: <T,>(selector: (state: { config: { theme: string } }) => T) =>
    selector({ config: { theme: "light" } }),
}));

vi.mock("../monitoring/otel", () => ({
  getSpanRecords: vi.fn(() => [
    {
      id: "span-1",
      traceId: "trace-export-1",
      name: "http.get",
      startTime: now - 1000,
      endTime: now,
      durationMs: 1000,
      status: "ok",
      attributes: {},
    },
  ]),
  subscribeSpanCollector: vi.fn(() => () => {}),
}));

import { OTELTraceViewer } from "../components/common/OTELTraceViewer";

const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const originalClick = HTMLAnchorElement.prototype.click;

afterEach(() => {
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  HTMLAnchorElement.prototype.click = originalClick;
  vi.restoreAllMocks();
});

describe("OTELTraceViewer 导出", () => {
  it("导出时挂载并清理 anchor，输出筛选后的 traces JSON", async () => {
    const createMock = vi.fn((_blob: Blob) => "blob:otel-export");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    let clickedAnchor: HTMLAnchorElement | null = null;
    HTMLAnchorElement.prototype.click = vi.fn(function (
      this: HTMLAnchorElement,
    ) {
      clickedAnchor = this;
      expect(this.isConnected).toBe(true);
      expect(this.parentElement).toBe(document.body);
    });

    const { unmount } = render(<OTELTraceViewer />);
    try {
      const exportButton = await screen.findByRole("button", {
        name: /导出 JSON/,
      });
      fireEvent.click(exportButton);
      expect(clickedAnchor).not.toBeNull();
      expect(clickedAnchor!.isConnected).toBe(false);
      expect(createMock).toHaveBeenCalledTimes(1);
      const blob = createMock.mock.calls[0]?.[0];
      const data = JSON.parse(await blob!.text()) as Array<{
        traceId: string;
        spans: Array<{ id: string }>;
      }>;
      expect(data).toHaveLength(1);
      expect(data[0]?.traceId).toBe("trace-export-1");
      expect(data[0]?.spans[0]?.id).toBe("span-1");
      expect(revokeMock).toHaveBeenCalledWith("blob:otel-export");
    } finally {
      unmount();
    }
  });
});
