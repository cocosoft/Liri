/**
 * W5：官方 Workbench UI 扩展包目录（客户端侧轻量元数据）与变体裁剪判定。
 *
 * 这里只放“目录/未安装引导”所需元数据，不加载扩展代码；真实 manifest/权限
 * 以 `extensions/<dir>/workbench.manifest.json` 为事实源（由测试对齐）。
 */

export interface OfficialWorkbenchPack {
  id: string;
  label: string;
  dir: string;
  navId: string;
  capabilities: readonly string[];
  permissions: readonly string[];
}

export const OFFICIAL_WORKBENCH_PACKS: readonly OfficialWorkbenchPack[] = [
  {
    id: "openliri.wb-evals",
    label: "消融评测",
    dir: "wb-evals",
    navId: "wb-evals",
    capabilities: ["workbench.ui"],
    permissions: [],
  },
  {
    id: "openliri.wb-tts",
    label: "语音合成",
    dir: "wb-tts",
    navId: "wb-tts",
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
  {
    id: "openliri.wb-image",
    label: "图像工坊",
    dir: "wb-image",
    navId: "wb-image",
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
  {
    id: "openliri.wb-office",
    label: "办公套件",
    dir: "wb-office",
    navId: "wb-office",
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
  {
    id: "openliri.wb-media",
    label: "媒体工坊",
    dir: "wb-media",
    navId: "wb-media",
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
  {
    id: "openliri.wb-voice",
    label: "语音输入",
    dir: "wb-voice",
    navId: "wb-voice-test",
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
];

export interface VariantDropFlags {
  dropOffice: boolean;
  dropMedia: boolean;
}

export function getVariantDropFlags(
  env: Record<string, unknown> | undefined,
): VariantDropFlags {
  return {
    dropOffice: env?.VITE_DROP_OFFICE === "true",
    dropMedia: env?.VITE_DROP_MEDIA === "true",
  };
}

const OFFICE_NAV_IDS = new Set(["wb-office"]);
const MEDIA_NAV_IDS = new Set([
  "wb-media",
  "wb-tts",
  "wb-image",
  "wb-voice-test",
]);

/** 构建期裁剪时隐藏领域入口（默认 false，不改变现有导航行为）。 */
export function isNavEntryDroppedByVariant(
  navId: string,
  flags: VariantDropFlags,
): boolean {
  if (flags.dropOffice && OFFICE_NAV_IDS.has(navId)) return true;
  if (flags.dropMedia && MEDIA_NAV_IDS.has(navId)) return true;
  return false;
}
