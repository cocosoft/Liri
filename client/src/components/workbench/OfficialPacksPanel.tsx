/**
 * W5：未安装的官方 UI 扩展包轻量引导卡片。
 *
 * 只展示目录元数据（能力/权限），不加载扩展代码；安装入口跳转现有插件市场。
 */
import { OFFICIAL_WORKBENCH_PACKS } from "@/config/officialPacks";

export interface OfficialPacksPanelProps {
  installedIds: readonly string[];
  onOpenMarket?: () => void;
}

export default function OfficialPacksPanel({
  installedIds,
  onOpenMarket,
}: OfficialPacksPanelProps) {
  const installed = new Set(installedIds);
  const packs = OFFICIAL_WORKBENCH_PACKS.filter((pack) => !installed.has(pack.id));
  if (packs.length === 0) return null;
  return (
    <section
      data-testid="official-packs-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700"
    >
      <h3 className="mb-2 text-sm font-semibold">官方扩展包</h3>
      <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
        以下能力包尚未安装；点击前往市场查看权限说明并按需启用，不会加载扩展代码。
      </p>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {packs.map((pack) => (
          <li
            key={pack.id}
            data-pack-id={pack.id}
            className="rounded border border-gray-100 p-2 text-xs dark:border-gray-700"
          >
            <div className="font-medium">{pack.label}</div>
            <div className="mt-1 text-gray-500 dark:text-gray-400">
              能力：{pack.capabilities.join("、") || "无"}
            </div>
            <div className="text-gray-500 dark:text-gray-400">
              权限：{pack.permissions.length > 0 ? pack.permissions.join("、") : "无额外权限"}
            </div>
            <button
              type="button"
              onClick={() => onOpenMarket?.()}
              className="mt-2 rounded border border-gray-200 px-2 py-1 text-xs hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
            >
              前往市场安装
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
