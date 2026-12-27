import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Issue #1004：ModelPage 必须展示 modelStore.error，并为启停/删除/行内编辑失败提供可见反馈。
 */
const src = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf8",
);

describe("ModelPage 模型操作错误反馈接线（Issue #1004）", () => {
  it("解构并渲染 modelStore 错误横幅", () => {
    expect(src).toContain("error: modelError");
    expect(src).toContain("clearError: clearModelError");
    expect(src).toMatch(/\{modelError && \(/);
    expect(src).toContain("onClick={clearModelError}");
  });

  it("行内编辑、启停与删除失败均 toast 反馈", () => {
    const editStart = src.indexOf("const handleSaveEditModel");
    const editEnd = src.indexOf("const handleCancelEditModel", editStart);
    expect(editStart).toBeGreaterThan(-1);
    expect(editEnd).toBeGreaterThan(editStart);
    expect(src.slice(editStart, editEnd)).toContain("toastError(");

    const toggleAt = src.indexOf("await toggleModel(model.id);");
    expect(toggleAt).toBeGreaterThan(-1);
    expect(src.slice(toggleAt, toggleAt + 300)).toContain("toastError(");

    const deleteAt = src.indexOf("deleteModel(model.id).catch(");
    expect(deleteAt).toBeGreaterThan(-1);
    expect(src.slice(deleteAt, deleteAt + 200)).toContain("toastError(");
  });
});
