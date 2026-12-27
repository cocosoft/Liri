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
            "/logs?frontendLevel=warn&frontendModule=api&frontendQuery=hello",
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
        };
        total: number;
        logs: Array<{ module: string; level: string; message: string }>;
      };
      expect(payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(payload.filters).toEqual({
        level: "warn",
        module: "api",
        search: "hello",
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
});
