/**
 * Issue #379：设置默认模型弹窗不得承诺后端不支持的“留空清除”，
 * 空输入应视为取消，非空输入需 trim 后提交。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);
const zhSettings = readFileSync(
  resolve(__dirname, "../i18n/locales/zh/settings.ts"),
  "utf-8",
);
const enSettings = readFileSync(
  resolve(__dirname, "../i18n/locales/en/settings.ts"),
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

describe("ModelPage 设置默认模型弹窗（Issue #379）", () => {
  it("trim 后提交、空输入直接返回，且不再使用 modelDefaultCleared 分支", () => {
    const block = sliceBetween(
      modelPage,
      "const handleSetDefaultModel = useCallback(",
      "const handleProbeModel",
    );
    expect(block).toContain(".trim()");
    expect(block).toContain("if (!trimmedModelId) return;");
    expect(block).toMatch(
      /modelSwitchService\.setDefaultModel\(\s*provider\.id,\s*trimmedModelId,?\s*\)/,
    );
    expect(block).not.toContain("modelDefaultCleared");
  });

  it("中英文 prompt 不再承诺留空清除默认", () => {
    const zhPrompt = sliceBetween(
      zhSettings,
      "modelSetDefaultPrompt:",
      "modelDefaultSetTo:",
    );
    expect(zhPrompt).toContain("模型 ID");
    expect(zhPrompt).not.toContain("留空清除");

    const enPrompt = sliceBetween(
      enSettings,
      "modelSetDefaultPrompt:",
      "modelDefaultSetTo:",
    );
    expect(enPrompt).toContain("model ID");
    expect(enPrompt.toLowerCase()).not.toContain("leave empty");
  });
});
