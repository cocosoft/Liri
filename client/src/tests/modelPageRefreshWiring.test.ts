/**
 * Issue #120：能力探测与供应商变更后的视图刷新接线锁。
 *
 * 之前这些写操作只更新自身局部状态/对应列表，模型主列表与孤儿区块要刷新页面才会更新。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const modelPage = readFileSync(
  resolve(__dirname, "../components/views/ModelPage.tsx"),
  "utf-8",
);
const adminStore = readFileSync(
  resolve(__dirname, "../stores/modelAdminStore.ts"),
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

describe("ModelPage 刷新联动（Issue #120）", () => {
  it("能力探测写回后刷新模型列表", () => {
    const block = sliceBetween(
      modelPage,
      "const handleProbeModel = useCallback(",
      "\n  return (",
    );
    expect(block).toContain("probeCapabilities");
    expect(block).toContain("loadModels()");
  });

  it("添加模型自动探测静态成功后刷新模型列表", () => {
    const block = sliceBetween(
      modelPage,
      "const handleAddModel = useCallback(",
      "const handleSyncOfficialPricing",
    );
    const thenBlock = sliceBetween(block, ".then(", ".catch(");
    expect(thenBlock).toContain("loadModels");
  });

  it("删除供应商后刷新模型列表与孤儿区块", () => {
    const block = sliceBetween(
      modelPage,
      "const handleDelete = useCallback(",
      "const handleRebindOrphan",
    );
    expect(block).toContain("store.deleteProvider");
    expect(block).toContain("loadModels()");
    expect(block).toContain("loadOrphans()");
  });

  it("保存供应商后刷新模型列表与孤儿区块", () => {
    const block = sliceBetween(
      modelPage,
      "const handleSave = useCallback(",
      "const handleDelete",
    );
    expect(block).toContain("loadModels()");
    expect(block).toContain("loadOrphans()");
  });

  it("启停供应商后刷新模型列表与孤儿区块", () => {
    const block = sliceBetween(
      modelPage,
      "const handleToggleProvider = useCallback(",
      "const handleRebindOrphan",
    );
    expect(block).toContain("store.toggleProvider");
    expect(block).toContain("loadModels()");
    expect(block).toContain("loadOrphans()");
  });

  it("providers:changed SSE 同步刷新 provider / orphan / 模型列表", () => {
    const block = adminStore.slice(
      adminStore.indexOf('sseService.on("providers:changed"'),
    );
    expect(block).toContain("loadProviders()");
    expect(block).toContain("loadOrphans()");
    expect(block).toContain("loadModels()");
  });
});
