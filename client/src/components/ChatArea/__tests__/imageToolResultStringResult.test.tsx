/**
 * 2026-12-02 真机回归：历史消息 / 流式 tool/result 落盘的是**字符串**。
 * 图片工具结果卡必须先把字符串解析为对象，否则 `images` 恒 undefined ⇒
 * 卡片显示「没有可显示的图片」（真机 `session_mwz477wj251057474e`）。
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("@/stores/chat", () => ({
  useChatStore: (selector: (s: { sendMessage: () => void }) => unknown) =>
    selector({ sendMessage: () => {} }),
}));

import ImageToolResult from "../ImageToolResult/ImageToolResult";

const baseToolCall = {
  id: "call_image_1",
  name: "image_display",
  arguments: {},
};

describe("ImageToolResult — 字符串结果归一", () => {
  it("image_display 字符串 JSON ⇒ 渲染缩略图，不显示空态", () => {
    const result = JSON.stringify({
      images: [
        {
          url: "/v1/images/static/media/demo.png",
          name: "demo.png",
          originalPath: "C:\\demo.png",
        },
      ],
      count: 1,
    });

    const { container } = render(
      <ImageToolResult toolCall={{ ...baseToolCall, result }} />,
    );

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/v1/images/static/media/demo.png");
    expect(container.textContent).not.toContain("image.noImagesGenerated");
    expect(container.textContent).not.toContain("chat.noImagesToDisplay");
  });

  it("非 JSON 旧结果 ⇒ 如实展示原文，不误报空态", () => {
    const { container } = render(
      <ImageToolResult
        toolCall={{ ...baseToolCall, result: "已显示 1 张图片（旧版纯文本）" }}
      />,
    );

    expect(container.textContent).toContain("已显示 1 张图片（旧版纯文本）");
    expect(container.textContent).not.toContain("chat.noImagesToDisplay");
  });
});
