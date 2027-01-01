// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdfPreview 单页渲染失败重试回归：
 * 单页 getPage/渲染失败时展示错误与「重试」按钮，点击后仅重绘本页，不重载整份文档。
 */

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

const getDocumentMock = vi.fn();
const pdfWorkerState = vi.hoisted(() => ({
  destroy: vi.fn(),
}));
const pdfNativeWorkerState = vi.hoisted(() => ({
  instances: [] as Array<{ terminate: ReturnType<typeof vi.fn> }>,
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: {},
  PDFWorker: class {
    port: unknown;
    constructor(opts: { port: unknown }) {
      this.port = opts.port;
    }
    destroy() {
      pdfWorkerState.destroy();
    }
  },
  getDocument: (...args: unknown[]) => getDocumentMock(...args),
  TextLayer: class {
    render() {
      return Promise.resolve();
    }
    cancel() {}
  },
}));
vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker", () => ({
  default: class {
    terminate = vi.fn();
    constructor() {
      pdfNativeWorkerState.instances.push(this);
    }
  },
}));

import PdfPreview from "../PdfPreview";

const FILE = {
  path: "/docs/demo.pdf",
  name: "demo.pdf",
  content: "",
  type: "pdf" as const,
};

function fakePdfBlob(): Blob {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  return {
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    size: bytes.byteLength,
  } as unknown as Blob;
}

function fakePdfPage() {
  return {
    getViewport: ({ scale }: { scale: number }) => ({
      width: 600 * scale,
      height: 800 * scale,
    }),
    render: () => ({
      promise: Promise.resolve(),
      cancel: () => {},
    }),
    getTextContent: async () => ({ items: [] }),
  };
}

describe("PdfPreview 单页渲染失败重试", () => {
  afterEach(() => {
    cleanup();
    getMock.mockReset();
    getDocumentMock.mockReset();
    pdfWorkerState.destroy.mockReset();
    pdfNativeWorkerState.instances.length = 0;
    vi.restoreAllMocks();
  });

  it("密码保护 PDF：输入密码后带 password 重试并展示预览", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const passwordError = Object.assign(new Error("No password given"), {
      name: "PasswordException",
    });
    const destroyMock = vi.fn().mockResolvedValue(undefined);
    getDocumentMock
      .mockReturnValueOnce({
        promise: Promise.reject(passwordError),
      })
      .mockReturnValueOnce({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => fakePdfPage(),
          getOutline: async () => null,
          destroy: destroyMock,
        }),
      });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });

    render(<PdfPreview file={FILE} />);

    const input = await screen.findByTestId("pdf-password-input");
    fireEvent.change(input, { target: { value: "secret" } });
    fireEvent.click(screen.getByTestId("pdf-password-submit"));

    await waitFor(() => expect(getDocumentMock).toHaveBeenCalledTimes(2));
    const secondOptions = getDocumentMock.mock.calls[1]![0] as {
      password?: string;
    };
    expect(secondOptions.password).toBe("secret");
    await waitFor(() =>
      expect(screen.queryByTestId("pdf-password-input")).toBeNull(),
    );
  });

  it("用 Vite worker 模块创建 PDF worker 并交给 getDocument，卸载时释放", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const destroyMock = vi.fn().mockResolvedValue(undefined);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: destroyMock,
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });

    const { unmount } = render(<PdfPreview file={FILE} />);

    await waitFor(() => expect(getDocumentMock).toHaveBeenCalledTimes(1));
    expect(pdfNativeWorkerState.instances).toHaveLength(1);
    const options = getDocumentMock.mock.calls[0]![0] as {
      worker?: unknown;
    };
    expect(options.worker).toBeDefined();
    expect(pdfNativeWorkerState.instances[0]!.terminate).not.toHaveBeenCalled();

    unmount();
    await waitFor(() => {
      expect(pdfNativeWorkerState.instances[0]!.terminate).toHaveBeenCalled();
      expect(pdfWorkerState.destroy).toHaveBeenCalled();
    });
  });

  it("单页渲染失败后点击重试只重绘本页，不重新加载文档", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const getPageMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("page boom"))
      .mockResolvedValueOnce(fakePdfPage());
    const destroyMock = vi.fn().mockResolvedValue(undefined);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: getPageMock,
        getOutline: async () => null,
        destroy: destroyMock,
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });

    const { container } = render(<PdfPreview file={FILE} />);

    const retryButton = await screen.findByTestId("pdf-page-retry");
    expect(screen.getByText("预览渲染失败")).toBeInTheDocument();
    expect(screen.getByText("page boom")).toBeInTheDocument();
    expect(getDocumentMock).toHaveBeenCalledTimes(1);
    expect(getPageMock).toHaveBeenCalledTimes(1);

    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(screen.queryByTestId("pdf-page-retry")).toBeNull();
    });
    expect(getDocumentMock).toHaveBeenCalledTimes(1);
    expect(getPageMock).toHaveBeenCalledTimes(2);
    expect(destroyMock).not.toHaveBeenCalled();
    const canvas = container.querySelector("canvas");
    expect(canvas?.style.display).toBe("block");
  });

  it("缩放重绘时保留旧位图直到新位图就绪（不闪骨架屏）", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const pendingRenders: Array<{ resolve: () => void }> = [];
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
      }),
      render: () => {
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        pendingRenders.push({ resolve });
        return { promise, cancel: () => {} };
      },
      getTextContent: async () => ({ items: [] }),
    };
    const getPageMock = vi.fn().mockResolvedValue(page);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: getPageMock,
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });

    const { container, rerender } = render(
      <PdfPreview file={FILE} contentZoom={100} />,
    );
    await waitFor(() => expect(pendingRenders).toHaveLength(1));
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.style.display).toBe("none");
    pendingRenders[0]!.resolve();
    await waitFor(() => expect(canvas.style.display).toBe("block"));
    const initialWidth = canvas.width;
    expect(initialWidth).toBeGreaterThan(0);

    rerender(<PdfPreview file={FILE} contentZoom={150} />);
    await waitFor(() => expect(pendingRenders).toHaveLength(2));
    // 新位图尚未就绪：旧位图保持可见，不切回占位骨架
    expect(canvas.style.display).toBe("block");

    pendingRenders[1]!.resolve();
    await waitFor(() => expect(canvas.width).toBeGreaterThan(initialWidth));
    expect(canvas.style.display).toBe("block");
  });
});
