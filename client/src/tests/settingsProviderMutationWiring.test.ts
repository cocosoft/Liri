/**
 * Issue #218：modelAdminStore 写操作返回 boolean（失败不抛异常），
 * 设置面板必须检查返回值，失败进入错误路径而不是提示成功/静默。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ollamaPanel = readFileSync(
  resolve(__dirname, "../components/settings/OllamaConfigPanel.tsx"),
  "utf-8",
);
const aiPanel = readFileSync(
  resolve(__dirname, "../components/settings/AIConfigPanel.tsx"),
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

describe("设置面板 Provider 写操作结果处理（Issue #218）", () => {
  it("OllamaConfigPanel：保存地址失败不提示成功", () => {
    const block = sliceBetween(
      ollamaPanel,
      "const handleSaveConfig = async () => {",
      "const handleToggleActive",
    );
    expect(block).toContain("const ok = await updateProvider(");
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    const toastAt = block.indexOf("ollamaAddressSaved");
    expect(toastAt).toBeGreaterThan(failAt);
  });

  it("OllamaConfigPanel：自动创建 Provider 失败不提示成功", () => {
    const block = sliceBetween(
      ollamaPanel,
      "const handleAutoCreateProvider = async () => {",
      "if (loading)",
    );
    expect(block).toContain("const ok = await createProvider(");
    const failAt = block.indexOf("if (!ok)");
    expect(failAt).toBeGreaterThan(-1);
    const toastAt = block.indexOf("ollamaProviderCreated");
    expect(toastAt).toBeGreaterThan(failAt);
  });

  it("OllamaConfigPanel：启停 Provider 失败进入错误路径", () => {
    const block = sliceBetween(
      ollamaPanel,
      "const handleToggleActive = async () => {",
      "const handleNavigateToModels",
    );
    expect(block).toContain("const ok = await toggleProvider(");
    expect(block).toContain("if (!ok)");
  });

  it("AIConfigPanel：启停 Provider 失败进入错误路径", () => {
    const block = sliceBetween(
      aiPanel,
      "const handleToggleProvider = async (id: string) => {",
      "const handleDetectLocal",
    );
    expect(block).toContain("const ok = await toggleProvider(id)");
    expect(block).toContain("if (!ok)");
  });
});
