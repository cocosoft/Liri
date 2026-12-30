/**
 * W5：把 `/v1/app/info` 中已启用的 Workbench 扩展 manifest 投影为导航条目。
 *
 * 仅允许 EXTENSIBLE_NAV_SLOTS 对应的工作台分组；核心 id/path 冲突由
 * extensionNavRegistry 拒绝并写审计。
 */
import { PluginIcon } from "@/assets/icons";
import type { FeatureModule } from "@/stores/root-store/types";
import {
  registerExtensionNavEntries,
  setExtensionReplacedNavIds,
  unregisterExtensionNavEntries,
  type NavEntry,
} from "./navRegistry";

export interface InstalledExtensionNavInfo {
  id: string;
  name?: string;
  moduleId: string;
  enabled?: boolean;
  state?: string;
  workbench?: {
    group?: string;
    nav?: {
      label?: unknown;
      description?: unknown;
      order?: number;
    };
  };
}

const GROUP_TO_SLOT: Record<
  string,
  "modules" | "observability-widget" | "connector" | "personal"
> = {
  modules: "modules",
  observability: "observability-widget",
  connect: "connector",
  personal: "personal",
};

/** 官方扩展 id → 被接管的旧内置导航 id（W5 灰度切换避免重复入口） */
const EXTENSION_REPLACED_NAV_IDS: Readonly<Record<string, string>> = {
  "openliri.wb-evals": "wb-evals",
  "openliri.wb-tts": "wb-tts",
  "openliri.wb-image": "wb-image",
  "openliri.wb-office": "wb-office",
  "openliri.wb-media": "wb-media",
  "openliri.wb-voice": "wb-voice-test",
};

let previousExtensionIds: ReadonlySet<string> = new Set();

function resolveLabel(label: unknown, fallback: string): string {
  if (typeof label === "string" && label.trim()) return label.trim();
  if (label && typeof label === "object") {
    const localized = label as {
      default?: unknown;
      zh?: unknown;
      en?: unknown;
    };
    for (const candidate of [localized.default, localized.zh, localized.en]) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return fallback;
}

/** 同步已启用扩展 moduleId 到模块门控集合（供动态导航 filterByEnabledModules 使用）。 */
export function syncInstalledExtensionModules(
  extensions: readonly InstalledExtensionNavInfo[],
  store: {
    modules: readonly FeatureModule[];
    registerModule(module: FeatureModule): void;
    unregisterModule(id: string): void;
  },
): void {
  const enabledModules = extensions.filter(
    (ext) =>
      ext.enabled &&
      ext.moduleId &&
      (!ext.state || ext.state === "enabled" || ext.state === "loaded"),
  );
  const moduleIds = new Set(enabledModules.map((ext) => ext.moduleId));
  for (const ext of enabledModules) {
    store.registerModule({
      id: ext.moduleId,
      type: "extension",
      enabled: true,
      pinned: false,
      tier: "base",
      paths: [`/extensions/${encodeURIComponent(ext.id)}`],
    });
  }
  for (const mod of store.modules.filter(
    (candidate) =>
      candidate.type === "extension" && !moduleIds.has(candidate.id),
  )) {
    store.unregisterModule(mod.id);
  }
}

export function syncInstalledExtensionNavEntries(
  extensions: readonly InstalledExtensionNavInfo[],
): void {
  const seen = new Set<string>();
  const replaced = new Set<string>();
  for (const extension of extensions) {
    const id = extension.id?.trim();
    const moduleId = extension.moduleId?.trim();
    if (!id || !moduleId) continue;
    seen.add(id);
    unregisterExtensionNavEntries(id);
    if (
      !extension.enabled ||
      (extension.state &&
        extension.state !== "enabled" &&
        extension.state !== "loaded")
    ) {
      continue;
    }
    const group = extension.workbench?.group ?? "";
    const slot = GROUP_TO_SLOT[group];
    if (!slot) continue;
    const label = resolveLabel(
      extension.workbench?.nav?.label,
      extension.name ?? id,
    );
    const entry: NavEntry = {
      id: `ext-nav:${id}`,
      labelKey: label,
      icon: PluginIcon,
      path: `/extensions/${encodeURIComponent(id)}`,
      moduleId,
      extensionSlot: slot,
      surfaces: ["workbench"],
      workbenchGroup: group as NavEntry["workbenchGroup"],
      ...(typeof extension.workbench?.nav?.order === "number"
        ? { order: { workbench: extension.workbench.nav.order } }
        : {}),
    };
    registerExtensionNavEntries(id, [entry]);
    const legacyId = EXTENSION_REPLACED_NAV_IDS[id];
    if (legacyId) replaced.add(legacyId);
  }
  setExtensionReplacedNavIds(replaced);
  for (const previous of previousExtensionIds) {
    if (!seen.has(previous)) unregisterExtensionNavEntries(previous);
  }
  previousExtensionIds = seen;
}
