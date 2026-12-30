/**
 * W6：扩展诊断摘要面板。
 *
 * 数据来自 `GET /v1/extensions/diagnostics`（宿主脱敏快照）；只读展示，
 * 不包含凭据/密钥，不触发扩展加载。
 */
import { useState } from "react";

export interface ExtensionDiagnosticsItem {
  id: string;
  version: string;
  state: string;
  grants: readonly string[];
  capabilities: readonly string[];
  permissions: readonly string[];
  mcpServers: readonly string[];
}

export interface ExtensionMarketplaceAuditItem {
  action: string;
  extensionId: string;
  version?: string;
  at: number;
}

export interface ExtensionDiagnosticsSnapshot {
  extensionCount: number;
  loaded: readonly string[];
  auditEvents: number;
  marketplaceAudit?: readonly ExtensionMarketplaceAuditItem[];
  extensions: readonly ExtensionDiagnosticsItem[];
}

export interface ExtensionDiagnosticsPanelProps {
  diagnostics: ExtensionDiagnosticsSnapshot | null | undefined;
}

export default function ExtensionDiagnosticsPanel({
  diagnostics,
}: ExtensionDiagnosticsPanelProps) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  if (!diagnostics || diagnostics.extensionCount === 0) return null;
  const json = JSON.stringify(diagnostics, null, 2);
  const copyDiagnostics = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(json);
      setCopyStatus("已复制诊断 JSON");
    } catch {
      // @ignore-catch — 剪贴板不可用时仅向用户提示（setCopyStatus），不阻断诊断面板
      setCopyStatus("复制失败，请手动选择");
    }
  };
  const downloadDiagnostics = (): void => {
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `extension-diagnostics-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };
  return (
    <section
      data-testid="extension-diagnostics-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700"
    >
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">扩展诊断</h3>
        <button
          type="button"
          onClick={() => void copyDiagnostics()}
          className="rounded border border-gray-200 px-2 py-0.5 text-xs hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
        >
          复制诊断 JSON
        </button>
        <button
          type="button"
          onClick={downloadDiagnostics}
          className="rounded border border-gray-200 px-2 py-0.5 text-xs hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
        >
          下载诊断 JSON
        </button>
        {copyStatus && (
          <span role="status" className="text-xs text-gray-500">
            {copyStatus}
          </span>
        )}
      </div>
      <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
        扩展 {diagnostics.extensionCount} 个 · 已加载{" "}
        {diagnostics.loaded.length} 个 · 审计事件 {diagnostics.auditEvents} 条
        {diagnostics.loaded.length > 0
          ? `（${diagnostics.loaded.join("、")}）`
          : ""}
        {diagnostics.marketplaceAudit !== undefined
          ? ` · 市场审计 ${diagnostics.marketplaceAudit.length} 条`
          : ""}
      </p>
      {diagnostics.marketplaceAudit &&
        diagnostics.marketplaceAudit.length > 0 && (
          <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
            最近市场操作：
            {diagnostics.marketplaceAudit
              .slice(-3)
              .map((event) => `${event.action}:${event.extensionId}`)
              .join("、")}
          </p>
        )}
      <ul className="space-y-1 text-xs">
        {diagnostics.extensions.map((extension) => (
          <li
            key={extension.id}
            data-extension-id={extension.id}
            className="rounded border border-gray-100 p-2 dark:border-gray-700"
          >
            <span className="font-medium">{extension.id}</span>{" "}
            <span className="text-gray-500">v{extension.version}</span>{" "}
            <span className="rounded bg-gray-100 px-1 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
              {extension.state}
            </span>
            <div className="mt-1 text-gray-600 dark:text-gray-300">
              授权：
              {extension.grants.length > 0 ? extension.grants.join("、") : "无"}
            </div>
            {extension.mcpServers.length > 0 && (
              <div className="text-gray-600 dark:text-gray-300">
                MCP：{extension.mcpServers.join("、")}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
