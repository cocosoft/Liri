/**
 * Issue #134：获取供应商可用模型失败必须有用户可见错误反馈（不得静默）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);
const zh = readFileSync(
  resolve(__dirname, "../i18n/locales/zh/settings.ts"),
  "utf-8",
);
const en = readFileSync(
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

describe("ModelPage 获取模型失败反馈（Issue #134）", () => {
  it("result 含 error 时 toast 错误，而不是静默", () => {
    const block = sliceBetween(
      modelPage,
      "const handleFetchModels = useCallback(",
      "const handleSearchChange",
    );
    expect(block).toContain('"error" in result');
    expect(block).toContain("toastError");
    expect(block).toContain("modelFetchFailed");
    // catch 不再静默吞错
    expect(block).not.toMatch(/catch\s*\{\s*\/\/\s*静默\s*\}/);
  });

  it("zh / en 均声明 modelFetchFailed 文案键", () => {
    expect(zh).toMatch(/^\s*modelFetchFailed:\s*"/m);
    expect(en).toMatch(/^\s*modelFetchFailed:\s*"/m);
  });
});
