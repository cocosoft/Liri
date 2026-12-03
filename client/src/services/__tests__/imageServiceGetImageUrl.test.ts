/**
 * 2026-12-02：本地绝对路径的图片 URL 必须走后端文件白名单服务。
 * 回归：`/v1/images/static/<绝对路径>` 会被 403（项目 output/ 不在图片安全根内）。
 */
import { describe, expect, it } from "vitest";
import { imageService } from "../imageService";
import { getBackendBaseUrl } from "../backendUrl";

describe("imageService.getImageUrl", () => {
  it("Windows 绝对路径 ⇒ /api/file/html（路径段编码）", () => {
    expect(imageService.getImageUrl("E:\\PY\\output\\扁舟一叶_竖幅.png")).toBe(
      `${getBackendBaseUrl()}/api/file/html/E%3A/PY/output/%E6%89%81%E8%88%9F%E4%B8%80%E5%8F%B6_%E7%AB%96%E5%B9%85.png`,
    );
  });

  it("相对 output/images 路径 ⇒ 图片静态服务", () => {
    expect(imageService.getImageUrl("output/images/2026-12-02/a.png")).toBe(
      "/v1/images/static/2026-12-02/a.png",
    );
  });
});
