// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import {
  buildInteractiveHtmlDocument,
  collectRelativeAssetRefs,
  mimeForRelativeAsset,
  resolveRelativeAssetPath,
} from "../htmlInteractiveDocument";

describe("htmlInteractiveDocument（HTML 交互预览自打包）", () => {
  it("解析相对资源路径，拒绝外链/内联/根路径/越界", () => {
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "./style.css"),
    ).toBe("E:\\output\\style.css");
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "../assets/app.js?v=1"),
    ).toBe("E:\\assets\\app.js");
    expect(resolveRelativeAssetPath("/home/user/demo.html", "img/a.png")).toBe(
      "/home/user/img/a.png",
    );

    expect(
      resolveRelativeAssetPath(
        "E:\\output\\demo.html",
        "https://cdn.test/a.css",
      ),
    ).toBeNull();
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "//cdn.test/a.css"),
    ).toBeNull();
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "data:text/css,body{}"),
    ).toBeNull();
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "/root.css"),
    ).toBeNull();
    expect(
      resolveRelativeAssetPath("E:\\output\\demo.html", "../../outside.css"),
    ).toBeNull();
  });

  it("收集相对脚本/样式/媒体引用并去重，忽略外链与内联", () => {
    const refs = collectRelativeAssetRefs(
      [
        '<script src="./app.js"></script>',
        '<script src="./app.js"></script>',
        '<link rel="stylesheet" href="style.css">',
        '<img src="https://cdn.test/a.png">',
        '<img src="./pic.png">',
        '<video poster="./poster.jpg"></video>',
        '<script src="/root.js"></script>',
        '<link rel="stylesheet" href="data:text/css,body{}">',
      ].join(""),
      "E:\\output\\demo.html",
    );
    expect(
      refs.map((ref) => `${ref.kind}:${ref.attr}:${ref.reference}`),
    ).toEqual([
      "script:src:./app.js",
      "stylesheet:href:style.css",
      "media:src:./pic.png",
      "media:poster:./poster.jpg",
    ]);
  });

  it("含 <base href> 时不打包相对资源（交由浏览器按 base 解析）", () => {
    const refs = collectRelativeAssetRefs(
      '<html><head><base href="https://cdn.test/app/"></head><body><script src="./app.js"></script><link rel="stylesheet" href="./style.css"></body></html>',
      "E:\\output\\demo.html",
    );
    expect(refs).toEqual([]);
  });

  it("推断脚本/样式/媒体 MIME", () => {
    expect(mimeForRelativeAsset("script", "a.js")).toBe("text/javascript");
    expect(mimeForRelativeAsset("stylesheet", "a.css")).toBe("text/css");
    expect(mimeForRelativeAsset("media", "E:\\output\\pic.png")).toBe(
      "image/png",
    );
  });

  it("打包源 HTML 与资源为可写入 srcDoc 的自包含文档", () => {
    const doc = buildInteractiveHtmlDocument("<p>hi</p>", [
      {
        kind: "script",
        attr: "src",
        reference: "./app.js",
        mime: "text/javascript",
        base64: "YWxlcnQoMSk=",
      },
    ]);
    expect(doc.startsWith("<!doctype html>")).toBe(true);
    expect(doc).toContain("document.write");
    expect(doc).toContain("URL.createObjectURL");

    const match = doc.match(/bytes\("([^"]+)"\)/);
    const binary = atob(match?.[1] ?? "");
    const decoded = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(binary, (ch) => ch.charCodeAt(0)),
      ),
    ) as { html: string; assets: Array<{ reference: string }> };
    expect(decoded.html).toBe("<p>hi</p>");
    expect(decoded.assets[0]?.reference).toBe("./app.js");
  });
});
