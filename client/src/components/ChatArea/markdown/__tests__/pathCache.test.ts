import { describe, expect, it } from "vitest";
import { matchFilePath } from "../pathCache";

describe("matchFilePath — 同名不同扩展的产物不得错配", () => {
  const known = [
    "C:\\Users\\csdnc\\.pyapp\\output\\修复验证.docx",
    "C:\\Users\\csdnc\\.pyapp\\output\\修复验证.pdf",
  ];

  it("提及 .pdf 命中 .pdf 而非同名前缀的 .docx", () => {
    expect(
      matchFilePath("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.pdf", known),
    ).toBe("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.pdf");
  });

  it("提及 .docx 命中 .docx", () => {
    expect(
      matchFilePath("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.docx", known),
    ).toBe("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.docx");
  });

  it("提及无扩展名时仍走无扩展名回退", () => {
    expect(
      matchFilePath("C:\\Users\\csdnc\\.pyapp\\output\\修复验证", known),
    ).toBe("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.docx");
  });

  it("仅存在 .docx 时提及 .pdf 不误配", () => {
    expect(
      matchFilePath("C:\\Users\\csdnc\\.pyapp\\output\\修复验证.pdf", [
        "C:\\Users\\csdnc\\.pyapp\\output\\修复验证.docx",
      ]),
    ).toBeNull();
  });
});
