/**
 * W6：本机扩展反馈收件箱列表/回放。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import ExtensionFeedbackInboxPanel from "../ExtensionFeedbackInboxPanel";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ExtensionFeedbackInboxPanel（W6）", () => {
  it("列出已保存反馈并回放选中条目 JSON", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/v1/extensions/feedback/ef_1" && init?.method === "DELETE") {
        return { ok: true, json: async () => ({ deleted: true }) };
      }
      if (
        url === "/v1/extensions/feedback/ef_1/candidate" &&
        init?.method === "POST"
      ) {
        return {
          ok: true,
          json: async () => ({
            candidate: {
              ok: true,
              id: "extension-feedback-ef_1",
              result: "created",
            },
          }),
        };
      }
      if (url === "/v1/extensions/feedback") {
        return {
          ok: true,
          json: async () => ({
            items: [
              {
                id: "ef_1",
                size: 32,
                modifiedAt: "2026-12-31T00:00:00.000Z",
                eventCount: 1,
                note: "语音失败",
              },
            ],
          }),
        };
      }
      if (url === "/v1/extensions/feedback/ef_1") {
        return {
          ok: true,
          json: async () => ({
            item: { id: "ef_1", json: '{"eventCount":1}' },
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ExtensionFeedbackInboxPanel />);
    const button = await screen.findByRole("button", {
      name: /ef_1.*1 条事件/,
    });
    expect(button).toHaveTextContent("语音失败");
    fireEvent.click(button);
    expect(
      await screen.findByTestId("extension-feedback-inbox-content"),
    ).toHaveTextContent('{"eventCount":1}');
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectURL = vi.fn(() => "blob:replay");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "复制反馈 JSON" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已复制反馈 JSON",
    );
    expect(writeText).toHaveBeenCalledWith('{"eventCount":1}');
    fireEvent.click(screen.getByRole("button", { name: "下载反馈 JSON" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:replay");

    fireEvent.click(screen.getByRole("button", { name: "转为 Badcase 候选" }));
    expect(
      await screen.findByTestId("feedback-candidate-status"),
    ).toHaveTextContent("extension-feedback-ef_1（created）");

    fireEvent.click(screen.getByRole("button", { name: "删除反馈 ef_1" }));
    await waitFor(() =>
      expect(screen.queryByTestId("extension-feedback-inbox-panel")).toBeNull(),
    );
  });

  it("空收件箱不渲染", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ items: [] }),
      }),
    );
    const { container } = render(<ExtensionFeedbackInboxPanel />);
    await waitFor(() =>
      expect(
        container.querySelector(
          '[data-testid="extension-feedback-inbox-panel"]',
        ),
      ).toBeNull(),
    );
  });
});
