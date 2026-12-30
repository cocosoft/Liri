/**
 * T9：工作台「已安装扩展」面板（来源/版本/权限/启停/卸载/更新）。
 * 只展示并触发回调，不直接信任扩展声明。
 */

export interface InstalledExtensionItem {
  id: string;
  name: string;
  version: string;
  source: "marketplace" | "local" | "builtin";
  enabled: boolean;
  capabilities: readonly string[];
  permissions: readonly string[];
  updateAvailable?: string;
}

import { useState } from "react";

export interface InstalledExtensionsPanelProps {
  extensions: readonly InstalledExtensionItem[];
  onDisable?: (id: string) => void;
  onEnable?: (id: string) => void;
  onOpen?: (id: string) => void;
  onRollback?: (id: string) => void;
  onUninstall?: (id: string, options?: { purgeData?: boolean }) => void;
  onUpdate?: (id: string) => void;
}

export default function InstalledExtensionsPanel({
  extensions,
  onDisable,
  onEnable,
  onOpen,
  onRollback,
  onUninstall,
  onUpdate,
}: InstalledExtensionsPanelProps) {
  const [purgeData, setPurgeData] = useState(false);
  if (extensions.length === 0) return null;
  return (
    <section
      data-testid="installed-extensions-panel"
      className="rounded-lg border border-gray-200 p-3 dark:border-gray-700"
    >
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold">已安装扩展</h3>
        <label className="flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300">
          <input
            type="checkbox"
            checked={purgeData}
            onChange={(event) => setPurgeData(event.target.checked)}
          />
          卸载时同时清理扩展数据
        </label>
      </div>
      <ul className="space-y-2">
        {extensions.map((ext) => (
          <li
            key={ext.id}
            data-extension-id={ext.id}
            className="rounded border border-gray-100 p-2 text-xs dark:border-gray-700"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{ext.name}</span>
              <span className="text-gray-500">v{ext.version}</span>
              <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
                {ext.source}
              </span>
              {ext.updateAvailable && (
                <span className="text-blue-600">
                  可更新 v{ext.updateAvailable}
                </span>
              )}
            </div>
            <div className="mt-1 text-gray-600 dark:text-gray-300">
              权限：
              {ext.permissions.length > 0
                ? ext.permissions.join("、")
                : "无额外权限"}
            </div>
            <div className="mt-2 flex gap-2">
              <button type="button" onClick={() => onOpen?.(ext.id)}>
                打开
              </button>
              <button
                type="button"
                onClick={() =>
                  ext.enabled ? onDisable?.(ext.id) : onEnable?.(ext.id)
                }
              >
                {ext.enabled ? "禁用" : "启用"}
              </button>
              {ext.updateAvailable && (
                <button type="button" onClick={() => onUpdate?.(ext.id)}>
                  更新
                </button>
              )}
              {onRollback && (
                <button type="button" onClick={() => onRollback(ext.id)}>
                  回滚
                </button>
              )}
              <button
                type="button"
                onClick={() => onUninstall?.(ext.id, { purgeData })}
              >
                卸载
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
