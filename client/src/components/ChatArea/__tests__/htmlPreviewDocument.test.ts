// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import {
  HTML_PREVIEW_STATIC_CSP,
  buildStaticHtmlDocument,
  summarizeStaticHtmlRestrictions,
} from "../htmlPreviewDocument";

describe("buildStaticHtmlDocument（HTML 静态预览清洗 + CSP）", () => {
  it("在 head 首位注入限制性 CSP（禁脚本/网络/表单/嵌套框架）", () => {
    const doc = buildStaticHtmlDocument(
      "<!DOCTYPE html><html><head><title>t</title></head><body><p>hi</p></body></html>",
    );
    expect(doc.startsWith("<!doctype html>")).toBe(true);

    const parsed = new DOMParser().parseFromString(doc, "text/html");
    const first = parsed.head.firstElementChild;
    expect(first?.tagName).toBe("META");
    expect(first?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(first?.getAttribute("content")).toBe(HTML_PREVIEW_STATIC_CSP);
    expect(HTML_PREVIEW_STATIC_CSP).toContain("script-src 'none'");
    expect(HTML_PREVIEW_STATIC_CSP).toContain("connect-src 'none'");
    expect(HTML_PREVIEW_STATIC_CSP).toContain("frame-src 'none'");
    expect(HTML_PREVIEW_STATIC_CSP).toContain("form-action 'none'");
  });

  it("移除脚本、事件属性、可跳转链接与外部资源标签", () => {
    const doc = buildStaticHtmlDocument(
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="https://evil.test/a.css"><meta name="x" content="y"></head><body onload="alert(1)"><script>alert(1)</script><iframe src="https://evil.test"></iframe><object data="x"></object><a href="javascript:alert(1)">link</a><img src="data:image/png;base64,AA==" alt="pic"></body></html>',
    );
    expect(doc).not.toContain("<script");
    expect(doc).not.toContain("<iframe");
    expect(doc).not.toContain("<object");
    expect(doc).not.toContain("onload=");
    expect(doc).not.toContain("javascript:alert");

    const parsed = new DOMParser().parseFromString(doc, "text/html");
    expect(parsed.querySelector('link[rel="stylesheet"]')).toBeNull();
    expect(parsed.body.textContent).toContain("link");
    expect(parsed.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,AA==",
    );
  });

  it("保留内联样式与正文结构", () => {
    const doc = buildStaticHtmlDocument(
      '<!DOCTYPE html><html><head><style>.card{color:red}</style></head><body><div class="card" style="padding:8px">hello</div></body></html>',
    );
    const parsed = new DOMParser().parseFromString(doc, "text/html");
    expect(parsed.head.querySelector("style")?.textContent).toContain(".card");
    expect(parsed.querySelector(".card")?.getAttribute("style")).toBe(
      "padding:8px",
    );
    expect(parsed.querySelector(".card")?.textContent).toBe("hello");
  });

  it("统计静态模式会禁用的脚本与外部/相对资源（忽略 data/blob 内联）", () => {
    const summary = summarizeStaticHtmlRestrictions(
      '<script>x</script><link rel="stylesheet" href="./a.css"><img src="data:image/png;base64,AA=="><img src="https://a.test/x.png"><a href="https://a.test">x</a><iframe src="./frame.html"></iframe>',
    );
    expect(summary).toEqual({ scripts: 1, resources: 3 });
  });
});
