/**
 * Issue #469：模型列表 Tab 必须接入关键词搜索过滤与无匹配空态。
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

describe("ModelPage 模型列表搜索（Issue #469）", () => {
  it("使用 filterModels 过滤 models，渲染 visibleModels 与搜索输入/无匹配空态", () => {
    expect(modelPage).toContain("modelListFilter");
    expect(modelPage).toContain("modelListQuery");
    expect(modelPage).toContain("filterModels(models, modelListQuery)");
    expect(modelPage).toContain("visibleModels");
    expect(modelPage).toContain("setModelListQuery");
    expect(modelPage).toContain("visibleModels.map(");
    expect(modelPage).not.toContain("models.map((model)");
    expect(modelPage).toContain("modelListSearchPlaceholder");
    expect(modelPage).toContain("modelListNoMatch");
  });

  it("中英文 i18n 均提供搜索占位与无匹配文案", () => {
    expect(zhSettings).toContain("modelListSearchPlaceholder:");
    expect(zhSettings).toContain("modelListNoMatch:");
    expect(enSettings).toContain("modelListSearchPlaceholder:");
    expect(enSettings).toContain("modelListNoMatch:");
  });
});
