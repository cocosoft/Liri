/**
 * W5：未安装的官方 UI 扩展包轻量引导卡片。
 *
 * 只展示目录元数据（能力/权限），不加载扩展代码；安装入口跳转现有插件市场。
 */
import { useState } from "react";
import { OFFICIAL_WORKBENCH_PACKS } from "@/config/officialPacks";

export interface OfficialPacksPanelProps {
  installedIds: readonly string[];
  catalogSizes?: Readonly<Record<string, number>>;
  onOpenMarket?: () => void;
  onInstall?: (id: string) => Promise<{ ok: boolean; error?: string }>;
}

export default function OfficialPacksPanel({
  installedIds,
  catalogSizes,
  onOpenMarket,
  onInstall,
}: OfficialPacksPanelProps) {
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const installed = new Set([...installedIds, ...hiddenIds]);
  const packs = OFFICIAL_WORKBENCH_PACKS.filter(
    (pack) => !installed.has(pack.id),
  );
  if (packs.length === 0) return null;

  const install = async (id: string): Promise<void> => {
    if (!onInstall || busyId) return;
    setBusyId(id);
    setError(null);
    try {
      const result = await onInstall(id);
      if (result.ok) {
        setHiddenIds((prev) => new Set(prev).add(id));
      } else {
        setError(result.error ?? "安装失败");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };
  return (
    <section
      data-testid="official-packs-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700"
    >
      <h3 className="mb-2 text-sm font-semibold">官方扩展包</h3>
      <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
        以下能力包尚未安装；点击安装会校验签名并按权限清单授权启用，不会加载扩展代码。
      </p>
      {error && (
        <p role="alert" className="mb-2 text-xs text-red-600">
          安装失败：{error}
        </p>
      )}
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
              权限：
              {pack.permissions.length > 0
                ? pack.permissions.join("、")
                : "无额外权限"}
            </div>
            <div className="text-gray-500 dark:text-gray-400">
              包大小：
              {typeof catalogSizes?.[pack.id] === "number"
                ? `${catalogSizes[pack.id]} bytes`
                : "安装时测量"}
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {onInstall ? (
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => void install(pack.id)}
                  className="rounded border border-gray-200 px-2 py-1 text-xs hover:border-blue-400 hover:text-blue-600 disabled:opacity-50 dark:border-gray-700"
                >
                  {busyId === pack.id ? "安装中…" : "安装并启用"}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => onOpenMarket?.()}
                className="rounded border border-gray-200 px-2 py-1 text-xs hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
              >
                前往市场安装
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
