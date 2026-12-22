// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const getMock = vi.fn();
vi.mock("../../../services/httpClient", () => ({
  http: { get: (...args: unknown[]) => getMock(...args) },
}));

import HtmlPreview from "../HtmlPreview";

function fakeBlob(text: string): Blob {
  const bytes = new TextEncoder().encode(text);
  return {
    text: async () => text,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    size: bytes.byteLength,
  } as unknown as Blob;
}

/** 从交互预览 srcDoc 中解出 bootstrap 打包的 payload */
function decodeInteractivePayload(srcDoc: string): {
  html: string;
  assets: Array<{ reference: string; base64: string; mime: string }>;
} {
  const match = srcDoc.match(/bytes\("([^"]+)"\)/);
  const base64 = match?.[1] ?? "";
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

const FILE = {
  path: "E:\\output\\demo.html",
  name: "demo.html",
  content: "",
  type: "html" as const,
};

describe("HtmlPreview（静态安全预览 + 交互沙箱预览）", () => {
  afterEach(() => {
    cleanup();
    getMock.mockReset();
  });

  it("默认静态预览：清洗脚本并注入 CSP，sandbox 为空", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: fakeBlob(
        "<!DOCTYPE html><html><body><p>hello</p><script>alert(1)</script></body></html>",
      ),
    });

    render(<HtmlPreview file={FILE} />);

    const frame = (await screen.findByTestId(
      "html-preview-static",
    )) as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("src")).toBeNull();
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Content-Security-Policy");
    expect(srcDoc).toContain("hello");
    expect(srcDoc).not.toContain("<script");
    expect(getMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent(FILE.path)}`,
      { responseType: "blob" },
    );
  });

  it("切到交互预览：带鉴权取回源 HTML 并打包为 srcDoc，sandbox 允许脚本但无 same-origin", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: fakeBlob("<html><body>ok</body></html>"),
    });

    render(<HtmlPreview file={FILE} />);
    await screen.findByTestId("html-preview-static");

    fireEvent.click(screen.getByRole("button", { name: "交互预览" }));

    const frame = (await screen.findByTestId(
      "html-preview-interactive",
    )) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBeNull();
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("document.write");
    expect(decodeInteractivePayload(srcDoc).html).toContain("<body>ok</body>");
    const sandbox = frame.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(screen.getByRole("button", { name: "交互预览" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("交互预览打包相对脚本与样式资源（带鉴权读取）", async () => {
    const source =
      '<html><head><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script></body></html>';
    getMock.mockImplementation(async (url: string) => {
      if (url.includes(encodeURIComponent(FILE.path))) {
        return { ok: true, data: fakeBlob(source) };
      }
      if (url.includes(encodeURIComponent("E:\\output\\app.js"))) {
        return { ok: true, data: fakeBlob("console.log('hi')") };
      }
      if (url.includes(encodeURIComponent("E:\\output\\style.css"))) {
        return { ok: true, data: fakeBlob("body{color:red}") };
      }
      return { ok: false, error: { message: "not found" } };
    });

    render(<HtmlPreview file={FILE} />);
    await screen.findByTestId("html-preview-static");
    fireEvent.click(screen.getByRole("button", { name: "交互预览" }));

    const frame = (await screen.findByTestId(
      "html-preview-interactive",
    )) as HTMLIFrameElement;
    const payload = decodeInteractivePayload(
      frame.getAttribute("srcdoc") ?? "",
    );
    expect(payload.assets.map((asset) => asset.reference).sort()).toEqual([
      "./app.js",
      "./style.css",
    ]);
    expect(payload.assets.find((a) => a.reference === "./app.js")?.mime).toBe(
      "text/javascript",
    );
  });

  it("静态预览存在被禁用脚本/资源时提示，并可从提示切到交互预览", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: fakeBlob(
        "<!DOCTYPE html><html><body><p>hi</p><script>alert(1)</script></body></html>",
      ),
    });
    render(<HtmlPreview file={FILE} />);
    await screen.findByTestId("html-preview-static");
    expect(screen.getByTestId("html-static-notice")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "切换到交互预览" }));
    expect(
      await screen.findByTestId("html-preview-interactive"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("html-static-notice")).toBeNull();
  });

  it("静态预览读取失败：展示错误并可重试", async () => {
    getMock
      .mockResolvedValueOnce({ ok: false, error: { message: "文件不存在" } })
      .mockResolvedValue({
        ok: true,
        data: fakeBlob("<html><body>recovered</body></html>"),
      });

    render(<HtmlPreview file={FILE} />);

    await waitFor(() => {
      expect(screen.getByText("文件不存在")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    const frame = (await screen.findByTestId(
      "html-preview-static",
    )) as HTMLIFrameElement;
    expect(frame.getAttribute("srcdoc")).toContain("recovered");
    expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
