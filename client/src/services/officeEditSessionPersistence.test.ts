import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadPersistedEditSessions,
  savePersistedEditSessions,
} from "./officeEditSessionPersistence";
import type { OfficeEditSession } from "../types/office";

function session(overrides: Record<string, unknown> = {}): OfficeEditSession {
  return {
    id: "sess-1",
    filePath: "/docs/a.docx",
    fileName: "a.docx",
    format: "docx",
    draftPath: "/output/.office-drafts/sess-1/a.docx",
    draftRelativePath: ".office-drafts/sess-1/a.docx",
    revision: 1,
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    operations: [],
    ...overrides,
  } as OfficeEditSession;
}

describe("officeEditSessionPersistence", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    sessionStorage.clear();
  });

  it("只持久化 active/conflict 会话并可读回；清空后移除 key", () => {
    savePersistedEditSessions({
      "a.docx": session(),
      "b.pdf": session({ id: "sess-2", fileName: "b.pdf", status: "conflict" }),
      "c.docx": session({ id: "sess-3", fileName: "c.docx", status: "committed" }),
    });
    const loaded = loadPersistedEditSessions();
    expect(Object.keys(loaded).sort()).toEqual(["a.docx", "b.pdf"]);
    expect(loaded["b.pdf"]?.status).toBe("conflict");

    savePersistedEditSessions({});
    expect(sessionStorage.length).toBe(0);
    expect(loadPersistedEditSessions()).toEqual({});
  });

  it("损坏/非法结构数据安全忽略", () => {
    sessionStorage.setItem("liri.office.edit-sessions.v1", "{bad-json");
    expect(loadPersistedEditSessions()).toEqual({});

    sessionStorage.setItem(
      "liri.office.edit-sessions.v1",
      JSON.stringify({ bad: { id: 123 }, ok: session() }),
    );
    expect(Object.keys(loadPersistedEditSessions())).toEqual(["ok"]);
  });
});
