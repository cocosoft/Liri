/**
 * Issue #776：模型切换器不得展示已禁用模型。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const switcher = readFileSync(
  resolve(__dirname, "../components/modelAdmin/ModelSwitcher.tsx"),
  "utf-8",
);

describe("ModelSwitcher 过滤禁用模型（Issue #776）", () => {
  it("仅展示启用的 chat 模型", () => {
    expect(switcher).toMatch(/m\.type === "chat"\s*&&\s*m\.enabled/);
  });
});
