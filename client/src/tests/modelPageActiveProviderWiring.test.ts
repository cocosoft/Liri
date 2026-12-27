/**
 * Issue #433：添加模型与孤儿重绑的供应商下拉必须过滤停用供应商，
 * 避免把模型绑定到运行时不可用的供应商。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);

describe("ModelPage 供应商选项过滤（Issue #433）", () => {
  it("计算 activeProviders 且两处下拉/弹窗只使用启用供应商", () => {
    expect(modelPage).toMatch(
      /store\.providers\.filter\(\s*\(p\)\s*=>\s*p\.isActive,?\s*\)/,
    );
    expect(modelPage).toContain("providers={activeProviders}");
    expect(modelPage).toContain("activeProviders.map");
    expect(modelPage).not.toContain("providers={store.providers}");
    expect(modelPage).not.toContain("store.providers.map((p)");
  });
});
