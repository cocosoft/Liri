import { describe, expect, it } from "vitest";
import { sanitizePptxSvg } from "../purifyConfig";

describe("sanitizePptxSvg", () => {
  it("保留 foreignObject 内的文本/表格与 data/blob 图片，同时过滤脚本与事件属性", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="100" height="50"><div><p>端到端富内容验证</p><table><tbody><tr><td>华东</td></tr></tbody></table><a href="javascript:alert(1)">bad</a><span onclick="alert(2)">evil</span><img src="x" onerror="alert(3)"/></div></foreignObject><image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/><image href="blob:http://localhost/abc" width="10" height="10"/><script>alert(4)</script></svg>`;

    const out = sanitizePptxSvg(svg);

    expect(out).toContain("端到端富内容验证");
    expect(out).toContain("<td>华东</td>");
    expect(out).toContain("data:image/png;base64");
    expect(out).toContain("blob:http://localhost/abc");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("onerror");
    expect(out).not.toContain("<script");
  });

  it("保留 SVG path 的 d 几何数据（饼图/自定义形状不被清洗掉）", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><path d="M 100 50 L 180 120 A 80 80 0 0 1 20 50 Z" fill="#4472C4"/><script>alert(1)</script></svg>`;

    const out = sanitizePptxSvg(svg);

    expect(out).toContain('d="M 100 50 L 180 120 A 80 80 0 0 1 20 50 Z"');
    expect(out).not.toContain("<script");
  });

  it("保留 http(s)/mailto 超链接 href，同时过滤 javascript: 链接", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="200" height="50"><a href="https://example.com/a">外链</a><a href="mailto:a@example.com">邮件</a><a href="javascript:alert(1)">bad</a></foreignObject></svg>`;

    const out = sanitizePptxSvg(svg);

    expect(out).toContain('href="https://example.com/a"');
    expect(out).toContain('href="mailto:a@example.com"');
    expect(out).not.toContain("javascript:");
  });
});
