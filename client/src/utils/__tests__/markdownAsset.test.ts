import { describe, expect, it } from "vitest";
import {
  resolveMarkdownAssetPath,
  resolveMarkdownAssetSrc,
} from "../markdownAsset";

describe("resolveMarkdownAssetSrc", () => {
  it("相对路径按 Markdown 所在目录解析为后端文件 URL", () => {
    const resolved = resolveMarkdownAssetSrc(
      "./images/a.png",
      "E:\\out\\docs\\readme.md",
    );
    expect(resolved).toContain("/api/file/html/");
    expect(resolved.endsWith("E%3A/out/docs/images/a.png")).toBe(true);
  });

  it("支持 ../ 回退与无前缀相对路径", () => {
    const resolved = resolveMarkdownAssetSrc(
      "../pic.png",
      "E:\\out\\docs\\readme.md",
    );
    expect(resolved.endsWith("E%3A/out/pic.png")).toBe(true);
  });

  it("Windows 绝对路径转为后端文件 URL", () => {
    const resolved = resolveMarkdownAssetSrc(
      "C:\\Users\\demo\\pic.png",
      "E:\\out\\readme.md",
    );
    expect(resolved.endsWith("C%3A/Users/demo/pic.png")).toBe(true);
  });

  it("绝对 URL / 危险协议 / 锚点原样返回", () => {
    expect(
      resolveMarkdownAssetSrc("https://a.com/x.png", "E:\\a.md"),
    ).toBe("https://a.com/x.png");
    expect(resolveMarkdownAssetSrc("javascript:alert(1)", "E:\\a.md")).toBe(
      "javascript:alert(1)",
    );
    expect(resolveMarkdownAssetSrc("#anchor", "E:\\a.md")).toBe("#anchor");
  });

  it("无基础路径时相对地址原样返回", () => {
    expect(resolveMarkdownAssetSrc("./a.png")).toBe("./a.png");
  });

  it("相对路径支持 URI 解码、多级 ../ 归一与查询串保留", () => {
    expect(
      resolveMarkdownAssetPath(
        "./images/%E5%9B%BE.png",
        "E:\\out\\docs\\readme.md",
      ),
    ).toBe("E:/out/docs/images/图.png");
    expect(
      resolveMarkdownAssetPath("../a/../pic.png", "E:\\out\\docs\\readme.md"),
    ).toBe("E:/out/pic.png");
    const resolved = resolveMarkdownAssetSrc(
      "./a.png?v=1",
      "E:\\out\\docs\\readme.md",
    );
    expect(resolved.endsWith("E%3A/out/docs/a.png?v=1")).toBe(true);
  });

  it("resolveMarkdownAssetPath 仅对本地引用返回路径", () => {
    expect(
      resolveMarkdownAssetPath("C:\\out\\pic.png", "E:\\out\\readme.md"),
    ).toBe("C:/out/pic.png");
    expect(
      resolveMarkdownAssetPath("https://a.com/x.png", "E:\\a.md"),
    ).toBeNull();
    expect(resolveMarkdownAssetPath("./a.png")).toBeNull();
  });
});
