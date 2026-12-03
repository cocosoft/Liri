/**
 * 2026-12-03：图片编辑卡必须内嵌产物预览（此前只有元数据 + 下载链接）。
 * 预览 URL 复用 `imageService.getImageUrl`：绝对路径走 `/api/file/html`。
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import ImageEditResultView from "../ImageToolResult/ImageEditResult";

describe("ImageEditResult — 产物预览", () => {
  it("有 outputPath ⇒ 渲染产物缩略图", () => {
    const { container } = render(
      <ImageEditResultView
        data={{
          action: "crop",
          outputPath: "E:\\PY\\output\\扁舟一叶_竖幅.png",
          width: 576,
          height: 1024,
        }}
      />,
    );

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toContain("/api/file/html/");
    expect(img?.getAttribute("alt")).toBe("扁舟一叶_竖幅.png");
  });

  it("无 outputPath ⇒ 不渲染预览", () => {
    const { container } = render(
      <ImageEditResultView
        data={{ action: "info", width: 100, height: 100 }}
      />,
    );

    expect(container.querySelector("img")).toBeNull();
  });

  it("批量结果按 item.outputPath 渲染缩略图", () => {
    const { container } = render(
      <ImageEditResultView
        data={{
          action: "batch",
          batchResults: [
            { action: "resize", outputPath: "E:\\PY\\output\\a.png" },
            { action: "crop", outputPath: "E:\\PY\\output\\b.png" },
          ],
        }}
      />,
    );

    expect(container.querySelectorAll("img")).toHaveLength(2);
  });
});
