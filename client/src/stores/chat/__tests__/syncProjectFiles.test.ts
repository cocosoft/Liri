/**
 * #2739：#2739 项目文件同步的 in-flight 去重、过期响应丢弃与错误分类回归。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";

const mocks = vi.hoisted(() => ({
  fetchProjectFiles: vi.fn(),
  handleClientError: vi.fn(),
}));

vi.mock("@/services/projectArtifactService", () => ({
  fetchProjectFiles: mocks.fetchProjectFiles,
}));
vi.mock("@/utils/handleError", () => ({
  handleClientError: mocks.handleClientError,
}));

import { createFileSlice, type FileSlice } from "../chat-file.slice";

const useTestStore = create<FileSlice>()((...args) => createFileSlice(...args));

beforeEach(() => {
  vi.clearAllMocks();
  useTestStore.setState({ sessionFiles: [] });
});

describe("#2739 syncProjectFiles 请求作用域与错误收敛", () => {
  it("同一 projectId 并发触发复用同一 in-flight 请求", async () => {
    let resolveFetch!: (value: unknown) => void;
    mocks.fetchProjectFiles.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const p1 = useTestStore.getState().syncProjectFiles("p1");
    const p2 = useTestStore.getState().syncProjectFiles("p1");
    expect(mocks.fetchProjectFiles).toHaveBeenCalledTimes(1);

    resolveFetch({ files: [], dirs: [], sandboxPath: "" });
    await Promise.all([p1, p2]);
    expect(mocks.handleClientError).not.toHaveBeenCalled();
  });

  it("切换会话后旧响应返回被丢弃，不覆盖新会话 sessionFiles", async () => {
    let resolveFetch!: (value: unknown) => void;
    mocks.fetchProjectFiles.mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const pending = useTestStore.getState().syncProjectFiles("p1");
    const nextFiles = [
      { path: "b.ts", name: "b.ts", type: "code", size: 1 },
    ] as never;
    useTestStore.setState({ sessionFiles: nextFiles });

    resolveFetch({
      files: [{ path: "a.ts", name: "a.ts", type: "code", size: 1 }],
      dirs: [],
      sandboxPath: "",
    });
    await pending;

    expect(useTestStore.getState().sessionFiles).toBe(nextFiles);
  });

  it("AbortError/取消静默，不 toast/不上报", async () => {
    mocks.fetchProjectFiles.mockRejectedValueOnce(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    );
    await useTestStore.getState().syncProjectFiles("p-abort");
    expect(mocks.handleClientError).not.toHaveBeenCalled();
  });

  it("真实网络错误只上报一次", async () => {
    mocks.fetchProjectFiles.mockRejectedValueOnce(new Error("network down"));
    await useTestStore.getState().syncProjectFiles("p-error");
    expect(mocks.handleClientError).toHaveBeenCalledTimes(1);
  });
});
