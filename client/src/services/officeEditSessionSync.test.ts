import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  broadcastOfficeEditSessionSync,
  OFFICE_EDIT_SESSION_SIGNAL_KEY,
} from "./officeEditSessionSync";
import { useOfficeStore } from "../stores/officeStore";
import type { OfficeEditSession } from "../types/office";

function session(
  revision = 1,
  overrides: Record<string, unknown> = {},
): OfficeEditSession {
  return {
    id: "sess-1",
    filePath: "/docs/a.docx",
    fileName: "a.docx",
    format: "docx",
    draftPath: "/output/.office-drafts/sess-1/a.docx",
    draftRelativePath: ".office-drafts/sess-1/a.docx",
    revision,
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    operations: [],
    ...overrides,
  } as OfficeEditSession;
}

function dispatchSignal(payload: unknown): void {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: OFFICE_EDIT_SESSION_SIGNAL_KEY,
      newValue: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
  );
}

describe("officeEditSessionSync 跨标签页同步", () => {
  const originalSessions = useOfficeStore.getState().editSessions;
  const originalSelected = useOfficeStore.getState().selectedFile;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useOfficeStore.setState({
      editSessions: {},
      selectedFile: null,
      previewState: "idle",
    });
  });

  afterEach(() => {
    useOfficeStore.setState({
      editSessions: originalSessions,
      selectedFile: originalSelected,
    });
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("接收其它标签页 upsert/remove 信号并忽略过期 revision 与非法信号", () => {
    const s = session(2);
    dispatchSignal({ type: "upsert", fileId: "a.docx", session: s });
    expect(useOfficeStore.getState().editSessions["a.docx"]?.revision).toBe(2);

    // 旧 revision 信号不覆盖新状态
    dispatchSignal({
      type: "upsert",
      fileId: "a.docx",
      session: session(1),
    });
    expect(useOfficeStore.getState().editSessions["a.docx"]?.revision).toBe(2);

    // 非法 JSON 忽略
    expect(() => dispatchSignal("{bad-json")).not.toThrow();

    // 会话 id 不匹配的 remove 忽略
    dispatchSignal({
      type: "remove",
      fileId: "a.docx",
      sessionId: "other-session",
    });
    expect(useOfficeStore.getState().editSessions["a.docx"]).toBeTruthy();
    dispatchSignal({
      type: "remove",
      fileId: "a.docx",
      sessionId: "sess-1",
    });
    expect(useOfficeStore.getState().editSessions["a.docx"]).toBeUndefined();
  });

  it("广播写入 localStorage 信号键，不直接改动本标签页 store", () => {
    broadcastOfficeEditSessionSync({
      type: "upsert",
      fileId: "a.docx",
      session: session(1),
    });
    const raw = localStorage.getItem(OFFICE_EDIT_SESSION_SIGNAL_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toMatchObject({
      type: "upsert",
      fileId: "a.docx",
    });
    expect(useOfficeStore.getState().editSessions["a.docx"]).toBeUndefined();
  });
});
