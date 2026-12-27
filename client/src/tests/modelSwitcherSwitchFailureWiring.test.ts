/**
 * Issue #791：模型切换失败时不得写回会话模型或关闭面板。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const store = readFileSync(
  resolve(__dirname, "../stores/modelSwitchStore.ts"),
  "utf-8",
);
const switcher = readFileSync(
  resolve(__dirname, "../components/modelAdmin/ModelSwitcher.tsx"),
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
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("ModelSwitcher 切换失败保护（Issue #791）", () => {
  it("switchModel 返回 boolean，失败保留提示并返回 false", () => {
    expect(store).toContain(
      "switchModel: (modelId: string) => Promise<boolean>;",
    );
    const block = sliceBetween(
      store,
      "switchModel: async (modelId) => {",
      "loadTasks: async () => {",
    );
    expect(block).toContain("return true;");
    expect(block).toContain("return false;");
    expect(block).toContain("toastError");
    expect(block).toContain("handleClientError");
  });

  it("handleSwitch 失败提前返回，不写回会话/不关闭面板", () => {
    const block = sliceBetween(
      switcher,
      "const handleSwitch = useCallback(",
      "const currentTaskType",
    );
    expect(block).toContain("const ok = await switchModel(modelId);");
    const failAt = block.indexOf("if (!ok) return;");
    expect(failAt).toBeGreaterThan(-1);
    expect(failAt).toBeLessThan(block.indexOf("useSessionStore.setState"));
    expect(failAt).toBeLessThan(block.indexOf("updateSessionMeta"));
    expect(failAt).toBeLessThan(block.indexOf("onClose();"));
  });
});
