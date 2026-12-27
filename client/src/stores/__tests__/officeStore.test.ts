// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * officeStore 文件列表/选中态/预览缓存一致性回归测试（复查清单附十八 #7/#17）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const listFilesMock = vi.fn();
const uploadDocMock = vi.fn();

vi.mock("../../services/officeApi", () => ({
  officeApi: {
    listFiles: (...args: unknown[]) => listFilesMock(...args),
    uploadDoc: (...args: unknown[]) => uploadDocMock(...args),
  },
}));

import { useOfficeStore } from "../officeStore";
import type { DocItem } from "../../types/office";

function doc(name: string, mtime = 1000, size = 10): DocItem {
  return { name, size, mtime, path: `/docs/${name}` };
}

describe("officeStore 文件列表与预览缓存一致性", () => {
  beforeEach(() => {
    listFilesMock.mockReset();
    uploadDocMock.mockReset();
    useOfficeStore.setState({
      fileList: [],
      selectedFile: null,
      previewState: "idle",
      previewError: null,
      previewCache: {},
      docStatus: null,
      docTemplates: [],
    });
  });

  it("setDocStatus 传入 docs 时刷新选中对象（path/mtime 更新）", () => {
    const store = useOfficeStore.getState();
    store.setDocStatus("ok", [], [doc("a.txt", 1000)]);

    const oldSelected = useOfficeStore.getState().fileList[0];
    useOfficeStore.setState({ selectedFile: oldSelected });

    store.setDocStatus("ok", [], [doc("a.txt", 2000)]);

    const selected = useOfficeStore.getState().selectedFile;
    expect(selected?.name).toBe("a.txt");
    expect(selected?.mtime).toBe(2000);
  });

  it("setDocStatus 传入 docs 且选中文件被删除时清空选中并复位预览态", () => {
    useOfficeStore.setState({
      fileList: [{ ...doc("gone.pptx"), id: "gone.pptx" }],
      selectedFile: { ...doc("gone.pptx"), id: "gone.pptx" },
      previewState: "error",
      previewError: "旧错误",
    });

    useOfficeStore.getState().setDocStatus("ok", [], [doc("other.txt")]);

    const state = useOfficeStore.getState();
    expect(state.selectedFile).toBeNull();
    expect(state.previewState).toBe("idle");
    expect(state.previewError).toBeNull();
  });

  it("setDocStatus 传入 docs 时清理已删除文件的预览缓存", () => {
    useOfficeStore.setState({
      previewCache: {
        "keep.docx": { html: "<p>k</p>", timestamp: 1, mtime: 1000 },
        "removed.xlsx": { html: "<p>r</p>", timestamp: 2, mtime: 1000 },
      },
    });

    useOfficeStore.getState().setDocStatus("ok", [], [doc("keep.docx")]);

    const cache = useOfficeStore.getState().previewCache;
    expect(Object.keys(cache)).toEqual(["keep.docx"]);
  });

  it("setDocStatus 不传 docs 时保留现有文件列表与预览缓存", () => {
    const files = [{ ...doc("a.txt"), id: "a.txt" }];
    useOfficeStore.setState({
      fileList: files,
      previewCache: { "a.txt": { html: "x", timestamp: 1, mtime: 1000 } },
      docTemplates: ["tpl"],
    });

    useOfficeStore.getState().setDocStatus("active");

    const state = useOfficeStore.getState();
    expect(state.fileList).toBe(files);
    expect(state.previewCache["a.txt"]).toBeDefined();
    expect(state.docTemplates).toEqual(["tpl"]);
  });

  it("refreshFileList 清理缓存并同步选中项", async () => {
    useOfficeStore.setState({
      selectedFile: { ...doc("a.txt", 1000), id: "a.txt" },
      previewCache: {
        "a.txt": { html: "old", timestamp: 1, mtime: 1000 },
        "stale.txt": { html: "stale", timestamp: 2, mtime: 1000 },
      },
    });
    listFilesMock.mockResolvedValue([doc("a.txt", 3000), doc("b.txt")]);

    await useOfficeStore.getState().refreshFileList();

    const state = useOfficeStore.getState();
    expect(state.selectedFile?.mtime).toBe(3000);
    expect(Object.keys(state.previewCache)).toEqual(["a.txt"]);
  });

  it("refreshFileList 失败时保留旧列表、选中与缓存", async () => {
    const oldFile = { ...doc("a.txt", 1000), id: "a.txt" };
    useOfficeStore.setState({
      fileList: [oldFile],
      selectedFile: oldFile,
      previewCache: {
        "a.txt": { html: "keep", timestamp: 1, mtime: 1000 },
      },
    });
    listFilesMock.mockRejectedValue(new Error("status failed"));

    await useOfficeStore.getState().refreshFileList();

    const state = useOfficeStore.getState();
    expect(state.fileList).toEqual([oldFile]);
    expect(state.selectedFile?.name).toBe("a.txt");
    expect(state.previewCache["a.txt"]).toBeDefined();
  });

  it("uploadAndSelectFile 上传返回 ok:false 时抛出异常且不选中", async () => {
    uploadDocMock.mockResolvedValue({ ok: false, error: { message: "boom" } });

    await expect(
      useOfficeStore.getState().uploadAndSelectFile(new File(["x"], "new.txt")),
    ).rejects.toThrow("boom");
    expect(useOfficeStore.getState().selectedFile).toBeNull();
  });

  it("uploadAndSelectFile 成功时清除同名旧缓存并选中新文件", async () => {
    useOfficeStore.setState({
      previewCache: {
        "new.txt": { html: "old", timestamp: 1, mtime: 1000 },
        "other.txt": { html: "keep", timestamp: 2, mtime: 1000 },
      },
    });
    uploadDocMock.mockResolvedValue({ ok: true });
    listFilesMock.mockResolvedValue([doc("new.txt", 5000), doc("other.txt")]);

    await useOfficeStore
      .getState()
      .uploadAndSelectFile(new File(["x"], "new.txt"));

    const state = useOfficeStore.getState();
    expect(state.previewCache["new.txt"]).toBeUndefined();
    expect(state.previewCache["other.txt"]).toBeDefined();
    expect(state.selectedFile?.name).toBe("new.txt");
    expect(state.selectedFile?.mtime).toBe(5000);
    expect(state.previewState).toBe("loading");
  });
});
