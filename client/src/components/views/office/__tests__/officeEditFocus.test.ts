import { describe, expect, it } from "vitest";
import {
  focusTargetFromEditSession,
  focusTargetFromReference,
} from "../officeEditFocus";

function sessionWith(reference?: string, revision = 1) {
  return {
    operations: [
      {
        revision,
        origin: "ai" as const,
        op: "set",
        summary: "edit",
        timestamp: 1,
        ...(reference ? { reference } : {}),
      },
    ],
  };
}

describe("focusTargetFromEditSession", () => {
  it("从 docx/xlsx/pptx/pdf reference 解析定位目标", () => {
    expect(
      focusTargetFromEditSession(
        sessionWith("[[office:a.docx#docx:paragraph=3]]"),
        0,
      ),
    ).toEqual({ kind: "docx", paragraphIndex: 2 });
    expect(
      focusTargetFromEditSession(
        sessionWith("[[office:book.xlsx#xlsx:汇总!B2:D8]]"),
        0,
      ),
    ).toEqual({
      kind: "xlsx",
      sheetName: "汇总",
      range: "B2:D8",
      activeCell: "B2",
    });
    expect(
      focusTargetFromEditSession(
        sessionWith("[[office:deck.pptx#pptx:4]]"),
        0,
      ),
    ).toEqual({ kind: "pptx", slideIndex: 3 });
    expect(
      focusTargetFromEditSession(
        sessionWith("[[office:doc.pdf#pdf:page=2]]"),
        0,
      ),
    ).toEqual({ kind: "pdf", page: 2 });
  });

  it("focusTargetFromReference 直接解析单个 reference", () => {
    expect(
      focusTargetFromReference("[[office:a.pdf#pdf:page=4]]"),
    ).toEqual({ kind: "pdf", page: 4 });
    expect(focusTargetFromReference(undefined)).toBeNull();
    expect(focusTargetFromReference("plain text")).toBeNull();
  });

  it("忽略旧 revision 与无 reference/无法解析的操作", () => {
    expect(
      focusTargetFromEditSession(
        sessionWith("[[office:a.docx#docx:paragraph=3]]", 1),
        1,
      ),
    ).toBeNull();
    expect(focusTargetFromEditSession(sessionWith(undefined), 0)).toBeNull();
    expect(
      focusTargetFromEditSession(sessionWith("no locator marker"), 0),
    ).toBeNull();
  });
});
