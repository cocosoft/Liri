/**
 * Feature Slice — 功能模块动态注册表
 *
 * 管理所有功能模块的注册、启用/禁用、固定排序。
 * 新模块通过 registerModule() 注册，无需修改类型定义或 ViewRouter。
 */

import type { StateCreator } from "zustand";
import type { FeatureModule } from "./types";
import type { RootState } from "./index";
import { createLogger } from "@/utils/logger";
// N-8/N-9：内置模块定义已收敛至 config/builtinModules.ts（单一事实来源）
import { BUILTIN_MODULES } from "@/config/builtinModules";
import { mapBackendDisabledToFeatureModules } from "@/config/backendModuleMap";

const logger = createLogger("root-store:featureSlice");

// ─── 版本分层（tier）占位 ─────────────────────────────

export type Tier = "base" | "pro";

/**
 * 当前版本（license 就绪前的占位来源）。
 * 优先级：VITE_TIER → localStorage `liri-tier` → 全功能（pro）。
 * license 体系恢复后由 licenseStore 驱动。
 */
export function getCurrentTier(): Tier {
  const envTier = import.meta.env.VITE_TIER as string | undefined;
  if (envTier === "pro" || envTier === "base") return envTier;
  try {
    const stored = localStorage.getItem("liri-tier");
    if (stored === "pro" || stored === "base") return stored;
  } catch {
    /* localStorage 不可用时忽略 */
  }
  // 默认全功能开放：tier 是 license 占位机制，未就绪前不得隐藏模块
  // （应用当前无正式用户；base 档会过滤掉唯一的 pro 模块 office，
  //  导致高区与首页均看不到「办公」）。开发与生产构建一致。
  // 需要复现基础版行为时：VITE_TIER=base，或 localStorage.setItem("liri-tier","base")。
  return "pro";
}

// ─── Slice 接口 ────────────────────────────────────────

export interface FeatureSlice {
  /** 已注册的功能模块列表 */
  modules: FeatureModule[];

  /** 快速访问的固定模块 ID */
  pinnedModuleIds: string[];

  /** 后端 `/v1/app/info` 同步下来的禁用功能模块 ID（不持久化，按次同步） */
  backendDisabledModuleIds: string[];

  // ─── 注册与查询 ───

  registerModule: (module: FeatureModule) => void;
  unregisterModule: (id: string) => void;
  getModule: (id: string) => FeatureModule | undefined;

  /** 按当前版本（tier）过滤后对用户可见的模块（一处过滤入口） */
  getVisibleModules: () => FeatureModule[];

  /** 应用后端模块启停快照（禁用列表来自 `/v1/app/info` 的 `modules.disabled`） */
  applyBackendModuleEnablement: (backendDisabledIds: readonly string[]) => void;

  // ─── 用户操作 ───
  // 注：以下 4 个方法当前无外部调用方，但均有真实实现，且 `pinnedModuleIds` 已纳入
  // 持久化白名单（`root-store/index.ts`），属"待接 UI 的能力"，故 Phase B **保留**。

  toggleModule: (id: string) => void;
  pinModule: (id: string) => void;
  unpinModule: (id: string) => void;
  reorderPinned: (fromIndex: number, toIndex: number) => void;
}

// ─── Slice 实现 ────────────────────────────────────────

export const createFeatureSlice: StateCreator<
  RootState,
  [],
  [],
  FeatureSlice
> = (set, get) => ({
  modules: [...BUILTIN_MODULES],
  pinnedModuleIds: BUILTIN_MODULES.filter((m) => m.pinned).map((m) => m.id),
  backendDisabledModuleIds: [],

  // ─── 注册/注销 ───
  registerModule: (module) => {
    const existing = get().modules.findIndex((m) => m.id === module.id);
    if (existing >= 0) {
      // 更新已注册模块（如补全 component）
      set((state) => ({
        modules: state.modules.map((m, i) =>
          i === existing ? { ...m, ...module } : m,
        ),
      }));
      logger.debug("模块更新", { moduleId: module.id });
      return;
    }
    set((state) => ({ modules: [...state.modules, module] }));
    logger.info("模块注册", { moduleId: module.id, type: module.type });
  },

  unregisterModule: (id) => {
    set((state) => ({
      modules: state.modules.filter((m) => m.id !== id),
      pinnedModuleIds: state.pinnedModuleIds.filter((pid) => pid !== id),
    }));
  },

  getModule: (id) => get().modules.find((m) => m.id === id),

  // 一处过滤：base 版隐藏 pro 模块；license 就绪后由 tier 来源驱动
  getVisibleModules: () => {
    const tier = getCurrentTier();
    const backendDisabled = new Set(get().backendDisabledModuleIds);
    return get().modules.filter(
      (m) =>
        ((m.tier ?? "base") === "base" || tier === "pro") &&
        !backendDisabled.has(m.id),
    );
  },

  applyBackendModuleEnablement: (backendDisabledIds) => {
    const featureDisabled = mapBackendDisabledToFeatureModules(
      backendDisabledIds,
    );
    set({ backendDisabledModuleIds: featureDisabled });
    logger.debug("后端模块启停同步", {
      backendDisabledCount: backendDisabledIds.length,
      featureDisabled,
    });
  },

  // ─── 开关 ───
  toggleModule: (id) => {
    set((state) => ({
      modules: state.modules.map((m) =>
        m.id === id ? { ...m, enabled: !m.enabled } : m,
      ),
    }));
  },

  pinModule: (id) => {
    set((state) => ({
      modules: state.modules.map((m) =>
        m.id === id ? { ...m, pinned: true } : m,
      ),
      pinnedModuleIds: [...new Set([id, ...state.pinnedModuleIds])],
    }));
  },

  unpinModule: (id) => {
    set((state) => ({
      modules: state.modules.map((m) =>
        m.id === id ? { ...m, pinned: false } : m,
      ),
      pinnedModuleIds: state.pinnedModuleIds.filter((pid) => pid !== id),
    }));
  },

  reorderPinned: (fromIndex, toIndex) => {
    set((state) => {
      const ids = [...state.pinnedModuleIds];
      const [moved] = ids.splice(fromIndex, 1);
      ids.splice(toIndex, 0, moved);
      return { pinnedModuleIds: ids };
    });
  },
});
