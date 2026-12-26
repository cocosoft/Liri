import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("../stores/configStore", () => ({
  useConfigStore: <T,>(selector: (state: { config: { theme: string } }) => T) =>
    selector({ config: { theme: "light" } }),
}));

vi.mock("../monitoring/otel", () => ({
  getSpanRecords: vi.fn(() => []),
  subscribeSpanCollector: vi.fn(() => () => {}),
}));

import { OTELTraceViewer } from "../components/common/OTELTraceViewer";

describe("OTELTraceViewer 状态机", () => {
  it("没有 Span 时进入明确空态而不是永久骨架屏", async () => {
    render(<OTELTraceViewer />);
    expect(await screen.findByText("数据已清空")).toBeInTheDocument();
  });
});
