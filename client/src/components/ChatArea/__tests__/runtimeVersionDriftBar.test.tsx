/**
 * #2661：运行中进程与磁盘代码/构建漂移提示条。
 *
 * 契约：drifted=true 才渲染（显示运行/磁盘 commit，可关闭）；未漂移/接口失败不渲染、不阻塞聊天。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mockGet = vi.fn();
vi.mock("../../../services/httpClient", () => ({
  http: { get: (...args: unknown[]) => mockGet(...args) },
  httpLegacy: { get: (...args: unknown[]) => mockGet(...args) },
}));

import RuntimeVersionDriftBar from "../RuntimeVersionDriftBar";

describe("#2661 RuntimeVersionDriftBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("漂移时渲染提示（含运行/磁盘版本），可关闭", async () => {
    mockGet.mockResolvedValue({
      runtime: {
        drift: {
          drifted: true,
          running: { buildCommit: "abc1234", appVersion: "1.0.0" },
          disk: { buildCommit: "def5678" },
        },
      },
    });
    const { container } = render(<RuntimeVersionDriftBar />);
    await waitFor(() =>
      expect(container.textContent ?? "").toContain("重启 Liri"),
    );
    expect(container.textContent ?? "").toContain("abc1234");
    expect(container.textContent ?? "").toContain("def5678");

    fireEvent.click(screen.getByRole("button"));
    expect(container.textContent ?? "").not.toContain("重启 Liri");
  });

  it("未漂移 ⇒ 不渲染", async () => {
    mockGet.mockResolvedValue({
      runtime: { drift: { drifted: false, running: {}, disk: {} } },
    });
    const { container } = render(<RuntimeVersionDriftBar />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(container.textContent ?? "").toBe("");
  });

  it("接口失败 ⇒ 静默不渲染", async () => {
    mockGet.mockRejectedValue(new Error("network"));
    const { container } = render(<RuntimeVersionDriftBar />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(container.textContent ?? "").toBe("");
  });
});
