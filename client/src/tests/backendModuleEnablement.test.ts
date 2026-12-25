import { afterEach, describe, expect, it } from "vitest";
import { mapBackendDisabledToFeatureModules } from "@/config/backendModuleMap";
import { useRootStore } from "@/stores/root-store";

afterEach(() => {
  useRootStore.getState().applyBackendModuleEnablement([]);
});

describe("后端模块启停同源", () => {
  it("后端禁用 ID 映射到对应前端功能模块（office ↔ doc 等）", () => {
    expect(mapBackendDisabledToFeatureModules(["doc", "chat"])).toEqual([
      "chat",
      "office",
    ]);
    expect(mapBackendDisabledToFeatureModules(["unknown-module"])).toEqual([]);
    expect(mapBackendDisabledToFeatureModules([])).toEqual([]);
  });

  it("applyBackendModuleEnablement 后 getVisibleModules 隐藏被禁用模块", () => {
    const store = useRootStore.getState();
    expect(store.getVisibleModules().some((m) => m.id === "office")).toBe(true);
    store.applyBackendModuleEnablement(["doc", "knowledge"]);
    const visible = useRootStore.getState().getVisibleModules();
    expect(visible.some((m) => m.id === "office")).toBe(false);
    expect(visible.some((m) => m.id === "knowledge")).toBe(false);
    expect(visible.some((m) => m.id === "chat")).toBe(true);
  });
});
