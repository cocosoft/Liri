import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const getMock = vi.fn();
const postMock = vi.fn();
vi.mock("../../../services/httpClient", () => ({
  http: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
  },
}));
const applyInlineEditMock = vi.hoisted(() => vi.fn());
vi.mock("../../views/office/officeInlineEdit", () => ({
  applyInlineOfficeEdit: applyInlineEditMock,
}));
const getDocumentMock = vi.fn();
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: {},
  PDFWorker: class {
    destroy() {}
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
    terminate() {}
  },
}));

import { useOfficeStore } from "../../../stores/officeStore";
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
      transform: [1, 0, 0, -1, 0, 800 * scale],
    }),
    render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    getTextContent: async () => ({ items: [] }),
  };
}

describe("PdfPreview 办公草稿协同", () => {
  afterEach(() => {
    cleanup();
    getMock.mockReset();
    postMock.mockReset();
    getDocumentMock.mockReset();
    applyInlineEditMock.mockReset();
    vi.restoreAllMocks();
    useOfficeStore.setState({
      selectedFile: null,
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
  });

  it("有草稿时从 /v1/doc/download 读草稿，上报 PDF 页锚点并提供 AI 本页入口", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    useOfficeStore.setState({
      selectedFile: {
        id: "demo.pdf",
        name: "demo.pdf",
        path: "/docs/demo.pdf",
        size: 100,
        mtime: 1,
      },
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    const input = document.createElement("input");
    input.setAttribute("data-office-chat-input", "");
    document.body.appendChild(input);
    try {
      render(
        <PdfPreview
          file={FILE}
          draftRelativePath=".office-drafts/sess-1/demo.pdf"
        />,
      );
      await waitFor(() => expect(getDocumentMock).toHaveBeenCalled());
      const loadUrl = getMock.mock.calls[0]?.[0] as string;
      expect(loadUrl).toContain("/v1/doc/download?file=");
      expect(loadUrl).toContain(
        encodeURIComponent(".office-drafts/sess-1/demo.pdf"),
      );
      await waitFor(() =>
        expect(useOfficeStore.getState().previewAnchor).toMatchObject({
          kind: "pdf",
          page: 1,
          pageCount: 2,
        }),
      );

      fireEvent.click(await screen.findByTestId("pdf-ask-ai-edit"));
      const refs = useOfficeStore.getState().composerRefs;
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        source: "selection",
        anchor: { kind: "pdf", page: 1, pageCount: 2 },
      });
      expect(input.value).toBe("请按我的要求修改第 1 页：");
    } finally {
      input.remove();
    }
  });

  it("双击页面位置直接添加文字叠加：换算 PDF 坐标并写入共享草稿", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    applyInlineEditMock.mockResolvedValue({ ok: true });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
      />,
    );
    const canvas = await screen.findByLabelText("PDF 1");
    const pageRoot = canvas.parentElement as HTMLElement;
    vi.spyOn(pageRoot, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.doubleClick(canvas, { clientX: 150, clientY: 200 });
    const textInput = (await screen.findByTestId(
      "pdf-inline-text-input",
    )) as HTMLTextAreaElement;
    fireEvent.change(textInput, { target: { value: "页内批注" } });
    fireEvent.click(screen.getByTestId("pdf-inline-text-save"));
    await waitFor(() =>
      expect(applyInlineEditMock).toHaveBeenCalledWith(selectedFile, {
        action: "text_overlay",
        page: 1,
        text: "页内批注",
        x: 150,
        y: 600,
        font_size: 14,
        color: "#111111",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("pdf-inline-text-editor")).toBeNull(),
    );
  });

  it("页内工具切换为印章：双击页面位置添加印章操作", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    applyInlineEditMock.mockResolvedValue({ ok: true });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
      />,
    );
    const canvas = await screen.findByLabelText("PDF 1");
    const pageRoot = canvas.parentElement as HTMLElement;
    vi.spyOn(pageRoot, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.change(screen.getByTestId("pdf-inline-tool"), {
      target: { value: "stamp" },
    });
    fireEvent.doubleClick(canvas, { clientX: 150, clientY: 200 });
    const textInput = (await screen.findByTestId(
      "pdf-inline-text-input",
    )) as HTMLTextAreaElement;
    fireEvent.change(textInput, { target: { value: "APPROVED" } });
    fireEvent.click(screen.getByTestId("pdf-inline-text-save"));
    await waitFor(() =>
      expect(applyInlineEditMock).toHaveBeenCalledWith(selectedFile, {
        action: "stamp",
        page: 1,
        text: "APPROVED",
        x: 150,
        y: 600,
        font_size: 18,
        color: "#CC0000",
        rotation: 0,
        opacity: 1,
      }),
    );
  });

  it("草稿 revision 变化原地重载并保留当前 PDF 页码", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      value: vi.fn(),
      writable: true,
      configurable: true,
    });
    getDocumentMock.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    }));
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    const { rerender } = render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
        draftRevision={1}
      />,
    );
    await waitFor(() => expect(getDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByLabelText("下一页"));
    await waitFor(() =>
      expect(
        (screen.getByTestId("pdf-page-input") as HTMLInputElement).value,
      ).toBe("2"),
    );

    rerender(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
        draftRevision={2}
      />,
    );
    await waitFor(() => expect(getDocumentMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    await waitFor(() =>
      expect(
        (screen.getByTestId("pdf-page-input") as HTMLInputElement).value,
      ).toBe("2"),
    );
  });

  it("页内工具切换为图片：双击位置放置工作区图片叠加", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    applyInlineEditMock.mockResolvedValue({ ok: true });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      fileList: [
        selectedFile,
        {
          id: "logo.png",
          name: "logo.png",
          path: "/docs/logo.png",
          size: 10,
          mtime: 1,
        },
      ],
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
      />,
    );
    const canvas = await screen.findByLabelText("PDF 1");
    const pageRoot = canvas.parentElement as HTMLElement;
    vi.spyOn(pageRoot, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.change(screen.getByTestId("pdf-inline-tool"), {
      target: { value: "image" },
    });
    fireEvent.doubleClick(canvas, { clientX: 150, clientY: 200 });
    const input = (await screen.findByTestId(
      "pdf-inline-text-input",
    )) as HTMLInputElement;
    expect(input).toHaveAttribute("list", "pdf-inline-image-paths");
    expect(
      document.querySelectorAll("#pdf-inline-image-paths option"),
    ).toHaveLength(1);
    fireEvent.change(input, { target: { value: "/docs/logo.png" } });
    fireEvent.click(screen.getByTestId("pdf-inline-text-save"));
    await waitFor(() =>
      expect(applyInlineEditMock).toHaveBeenCalledWith(selectedFile, {
        action: "image_overlay",
        page: 1,
        x: 150,
        y: 600,
        image_path: "/docs/logo.png",
        opacity: 1,
      }),
    );
  });

  it("PDF 表单字段：按控件矩形叠加输入，失焦写回 fill_form 草稿操作", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    applyInlineEditMock.mockResolvedValue({ ok: true });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockImplementation((url: unknown) => {
      if (
        typeof url === "string" &&
        (url.includes("/form-fields") || url.includes("/pdf-form-fields"))
      ) {
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            fields: [
              {
                name: "name",
                type: "text",
                value: "",
                required: true,
                widgets: [
                  { pageIndex: 0, x: 100, y: 100, width: 100, height: 20 },
                ],
              },
            ],
          },
        });
      }
      return Promise.resolve({ ok: true, data: fakePdfBlob() });
    });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      editSessions: {},
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/pdf-sess-1/demo.pdf"
        draftRevision={1}
      />,
    );
    const control = (await screen.findByTestId(
      "pdf-form-field-control-name",
    )) as HTMLInputElement;
    expect(control.value).toBe("");
    const missingHint = screen.getByTestId("pdf-form-required-missing");
    expect(missingHint).toBeTruthy();
    fireEvent.click(missingHint);
    expect(control).toHaveFocus();
    fireEvent.change(control, { target: { value: "Bob" } });
    expect(screen.queryByTestId("pdf-form-required-missing")).toBeNull();
    fireEvent.blur(control);
    await waitFor(() =>
      expect(applyInlineEditMock).toHaveBeenCalledWith(selectedFile, {
        action: "fill_form",
        fields: { name: "Bob" },
      }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByTestId("pdf-form-field-name")
          .getAttribute("data-highlighted"),
      ).toBe("true"),
    );
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
  });

  it("PDF 表单字段读取失败时显示重试入口，重试成功后渲染控件", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    let formAttempts = 0;
    getMock.mockImplementation((url: unknown) => {
      if (typeof url === "string" && url.includes("/pdf-form-fields")) {
        formAttempts += 1;
        if (formAttempts === 1) {
          return Promise.resolve({ ok: false, error: "读取表单字段失败" });
        }
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            fields: [
              {
                name: "name",
                type: "text",
                value: "Alice",
                widgets: [
                  { pageIndex: 0, x: 100, y: 100, width: 100, height: 20 },
                ],
              },
            ],
          },
        });
      }
      return Promise.resolve({ ok: true, data: fakePdfBlob() });
    });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      editSessions: {},
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(<PdfPreview file={FILE} />);
    const retry = await screen.findByTestId("pdf-form-fields-retry");
    expect(retry).toHaveTextContent("表单字段读取失败");
    fireEvent.click(retry);
    const control = (await screen.findByTestId(
      "pdf-form-field-control-name",
    )) as HTMLInputElement;
    expect(control.value).toBe("Alice");
  });

  it("PDF 表单字段读取缓存：同路径同 mtime 不重复请求，mtime 变化重新读取", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    let formCalls = 0;
    getMock.mockImplementation((url: unknown) => {
      if (typeof url === "string" && url.includes("/pdf-form-fields")) {
        formCalls += 1;
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            fields: [
              {
                name: "name",
                type: "text",
                value: "Alice",
                widgets: [
                  { pageIndex: 0, x: 100, y: 100, width: 100, height: 20 },
                ],
              },
            ],
          },
        });
      }
      return Promise.resolve({ ok: true, data: fakePdfBlob() });
    });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      editSessions: {},
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(<PdfPreview file={FILE} />);
    await screen.findByTestId("pdf-form-field-control-name");
    expect(formCalls).toBe(1);

    // 同路径同 mtime 的新对象引用：命中缓存不再请求
    useOfficeStore.setState({
      selectedFile: { ...selectedFile },
    });
    await waitFor(() =>
      expect(useOfficeStore.getState().selectedFile).not.toBe(null),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(formCalls).toBe(1);

    // mtime 变化：缓存失效重新请求
    useOfficeStore.setState({
      selectedFile: { ...selectedFile, mtime: 2 },
    });
    await waitFor(() => expect(formCalls).toBe(2));
  });

  it("PDF 叠加对象：加载叠加列表，选中后删除写入 delete_overlay 草稿操作", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    const baseSession = {
      id: "sess-overlay",
      filePath: "/docs/demo.pdf",
      fileName: "demo.pdf",
      format: "pdf",
      draftPath: "/output/.office-drafts/sess-overlay/demo.pdf",
      draftRelativePath: ".office-drafts/sess-overlay/demo.pdf",
      revision: 1,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      operations: [],
    };
    getMock.mockImplementation((url: unknown) => {
      if (typeof url === "string" && url.endsWith("/overlays")) {
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            overlays: [
              {
                revision: 1,
                action: "text_overlay",
                summary: "PDF text overlay",
                page: 1,
                x: 100,
                y: 200,
                width: 50,
                height: 20,
                text: "Hello",
              },
            ],
          },
        });
      }
      if (typeof url === "string" && url.includes("/form-fields")) {
        return Promise.resolve({
          ok: true,
          data: { success: true, fields: [] },
        });
      }
      if (
        typeof url === "string" &&
        url.endsWith("/edit-sessions/sess-overlay")
      ) {
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            session: { ...baseSession, revision: 2, updatedAt: 2 },
          },
        });
      }
      return Promise.resolve({ ok: true, data: fakePdfBlob() });
    });
    postMock.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        result: { sessionId: "sess-overlay", revision: 2, applied: true },
      },
    });
    useOfficeStore.setState({
      selectedFile,
      editSessions: { "demo.pdf": baseSession },
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-overlay/demo.pdf"
        draftRevision={1}
      />,
    );
    const overlayNode = await screen.findByTestId("pdf-overlay-1");
    fireEvent.pointerDown(overlayNode, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerUp(overlayNode, {
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    });
    await screen.findByTestId("pdf-overlay-delete-1");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("pdf-overlay-delete-1")).toBeNull();
    fireEvent.pointerDown(overlayNode, {
      button: 0,
      pointerId: 3,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerUp(overlayNode, {
      pointerId: 3,
      clientX: 0,
      clientY: 0,
    });
    await screen.findByTestId("pdf-overlay-delete-1");
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        "/v1/doc/edit-sessions/sess-overlay/operations",
        expect.objectContaining({
          operation: expect.objectContaining({ action: "text_overlay" }),
          expectedRevision: 1,
        }),
      ),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("pdf-overlay-delete-1")).toBeNull();
    fireEvent.pointerDown(overlayNode, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerUp(overlayNode, {
      pointerId: 2,
      clientX: 0,
      clientY: 0,
    });
    await screen.findByTestId("pdf-overlay-delete-1");
    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith(
        "/v1/doc/edit-sessions/sess-overlay/operations",
        expect.objectContaining({
          operation: { action: "delete_overlay", target_revision: 1 },
          expectedRevision: 2,
        }),
      ),
    );
  });

  it("PDF 表单字段：写回失败时恢复服务端值并提示错误", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    applyInlineEditMock.mockResolvedValue({
      ok: false,
      error: "填写表单字段失败",
    });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockImplementation((url: unknown) => {
      if (typeof url === "string" && url.includes("/form-fields")) {
        return Promise.resolve({
          ok: true,
          data: {
            success: true,
            fields: [
              {
                name: "name",
                type: "text",
                value: "Alice",
                widgets: [
                  { pageIndex: 0, x: 100, y: 100, width: 100, height: 20 },
                ],
              },
            ],
          },
        });
      }
      return Promise.resolve({ ok: true, data: fakePdfBlob() });
    });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      editSessions: {
        "demo.pdf": {
          id: "pdf-sess-2",
          filePath: "/docs/demo.pdf",
          fileName: "demo.pdf",
          format: "pdf",
          draftPath: "/output/.office-drafts/pdf-sess-2/demo.pdf",
          draftRelativePath: ".office-drafts/pdf-sess-2/demo.pdf",
          revision: 1,
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          operations: [],
        },
      },
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/pdf-sess-2/demo.pdf"
        draftRevision={1}
      />,
    );
    const control = (await screen.findByTestId(
      "pdf-form-field-control-name",
    )) as HTMLInputElement;
    fireEvent.change(control, { target: { value: "Bob" } });
    fireEvent.blur(control);
    await waitFor(() =>
      expect(screen.getByTestId("pdf-inline-error")).toBeTruthy(),
    );
    await waitFor(() => expect(control.value).toBe("Alice"));
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
  });

  it("高亮工具：拖拽绘制页面区域并写入高亮批注", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    applyInlineEditMock.mockResolvedValue({ ok: true });
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => fakePdfPage(),
        getOutline: async () => null,
        destroy: vi.fn().mockResolvedValue(undefined),
      }),
    });
    getMock.mockResolvedValue({ ok: true, data: fakePdfBlob() });
    const selectedFile = {
      id: "demo.pdf",
      name: "demo.pdf",
      path: "/docs/demo.pdf",
      size: 100,
      mtime: 1,
    };
    useOfficeStore.setState({
      selectedFile,
      composerRefs: [],
      previewAnchor: null,
      pendingFocusAnchor: null,
    });
    render(
      <PdfPreview
        file={FILE}
        draftRelativePath=".office-drafts/sess-1/demo.pdf"
      />,
    );
    const canvas = await screen.findByLabelText("PDF 1");
    const pageRoot = canvas.parentElement as HTMLElement;
    vi.spyOn(pageRoot, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.change(screen.getByTestId("pdf-inline-tool"), {
      target: { value: "highlight" },
    });
    fireEvent.pointerDown(pageRoot, {
      clientX: 100,
      clientY: 100,
      button: 0,
      pointerId: 1,
    });
    fireEvent.pointerMove(pageRoot, {
      clientX: 300,
      clientY: 160,
      pointerId: 1,
    });
    expect(await screen.findByTestId("pdf-highlight-drag")).toBeTruthy();
    fireEvent.pointerUp(pageRoot, {
      clientX: 300,
      clientY: 160,
      pointerId: 1,
    });
    await waitFor(() =>
      expect(applyInlineEditMock).toHaveBeenCalledWith(selectedFile, {
        action: "annotation",
        annotation_type: "highlight",
        page: 1,
        x: 100,
        y: 640,
        width: 200,
        height: 60,
        color: "#FFE066",
        opacity: 0.35,
      }),
    );
    await waitFor(() =>
      expect(useOfficeStore.getState().previewAnchor).toMatchObject({
        kind: "pdf",
        page: 1,
        region: { x: 100, y: 640, width: 200, height: 60 },
      }),
    );
    const input = document.createElement("input");
    input.setAttribute("data-office-chat-input", "");
    document.body.appendChild(input);
    try {
      fireEvent.click(screen.getByTestId("pdf-ask-ai-edit"));
      const refs = useOfficeStore.getState().composerRefs;
      expect(refs[0]?.anchor).toMatchObject({
        kind: "pdf",
        page: 1,
        region: { x: 100, y: 640, width: 200, height: 60 },
      });
      expect(input.value).toContain("选区区域");
      expect(input.value).toContain("x:100");
    } finally {
      input.remove();
    }
  });
});
