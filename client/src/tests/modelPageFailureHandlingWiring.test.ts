/**
 * Issue #121：模型管理写操作失败不得按成功处理（关弹窗 / 假成功 toast / 误刷新）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);

function sliceBetween(
  src: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(-1);
  return src.slice(start, end);
}

describe("ModelPage 写失败反馈（Issue #121）", () => {
  it("供应商保存/更新失败：toast 错误并 return，不关闭弹窗", () => {
    const block = sliceBetween(
      modelPage,
      "const handleSave = useCallback(",
      "const handleDelete",
    );
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    expect(block).toContain("toastError");
    const closeAt = block.indexOf("setShowEditor(false)");
    expect(closeAt).toBeGreaterThan(failAt);
  });

  it("添加模型失败：toast 错误并 return，不关闭添加弹窗", () => {
    const block = sliceBetween(
      modelPage,
      "const handleAddModel = useCallback(",
      "const handleSyncOfficialPricing",
    );
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    expect(block).toContain("toastError");
    const closeAt = block.indexOf("setShowAddModel(false)");
    expect(closeAt).toBeGreaterThan(failAt);
  });

  it("孤儿重绑失败：return，不弹成功 toast", () => {
    const block = sliceBetween(
      modelPage,
      "const handleRebindOrphan = useCallback(",
      "const handleDeleteOrphan",
    );
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    const successToastAt = block.indexOf("toastInfo(");
    expect(successToastAt).toBeGreaterThan(failAt);
  });

  it("供应商启停失败：return，不继续刷新", () => {
    const block = sliceBetween(
      modelPage,
      "const handleToggleProvider = useCallback(",
      "const handleRebindOrphan",
    );
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    const refreshAt = block.indexOf("loadModels()");
    expect(refreshAt).toBeGreaterThan(failAt);
  });
});
