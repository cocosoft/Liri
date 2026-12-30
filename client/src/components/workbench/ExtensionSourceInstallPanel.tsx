/**
 * W6：自定义来源扩展安装入口（local / GitHub）。
 *
 * 安装、授权、启用均走宿主 admin API；GitHub 来源由宿主安全 clone 适配器拉取，
 * 页面不直接访问网络或文件系统。
 */
import { useState } from "react";

export interface ExtensionSourceInspectionView {
  id: string;
  name: string;
  version: string;
  moduleId: string;
  capabilities: readonly string[];
  permissions: readonly string[];
  publisher?: string;
  signature?: "present" | "missing";
}

export interface ExtensionSourceInstallPanelProps {
  onInstalled?: () => Promise<void> | void;
}

export default function ExtensionSourceInstallPanel({
  onInstalled,
}: ExtensionSourceInstallPanelProps) {
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] =
    useState<ExtensionSourceInspectionView | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const inspect = async (): Promise<void> => {
    if (busy) return;
    const trimmed = source.trim();
    if (!trimmed) {
      setError("请输入扩展来源");
      return;
    }
    setBusy(true);
    setError(null);
    setInspection(null);
    setConfirmed(false);
    try {
      const response = await fetch("/v1/extensions/inspect-source", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: trimmed }),
      });
      const data = (await response.json().catch(() => null)) as {
        inspection?: ExtensionSourceInspectionView & { ok?: boolean };
        error?: { message?: string };
      } | null;
      if (!response.ok || !data?.inspection) {
        throw new Error(data?.error?.message ?? "来源检查失败");
      }
      setInspection(data.inspection);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const install = async (): Promise<void> => {
    if (busy) return;
    const trimmed = source.trim();
    if (!trimmed) {
      setError("请输入扩展来源");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const response = await fetch("/v1/extensions/install-source", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: trimmed }),
      });
      const data = (await response.json().catch(() => null)) as {
        result?: { ok?: boolean; id?: string; errors?: string[] };
        error?: { message?: string };
      } | null;
      if (!response.ok || !data?.result?.ok || !data.result.id) {
        throw new Error(
          data?.error?.message ??
            data?.result?.errors?.join("; ") ??
            "来源安装失败",
        );
      }
      const id = data.result.id;
      for (const action of ["approve", "enable"] as const) {
        const next = await fetch(
          `/v1/extensions/official/${encodeURIComponent(id)}/${action}`,
          { method: "POST" },
        );
        if (!next.ok) {
          throw new Error(`扩展 ${id} ${action} 失败`);
        }
      }
      setStatus(`已安装并启用：${id}`);
      setSource("");
      await onInstalled?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="extension-source-install-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 text-xs dark:border-gray-700"
    >
      <h3 className="mb-1 text-sm font-semibold">从来源安装扩展</h3>
      <p className="mb-2 text-gray-500 dark:text-gray-400">
        支持本地目录 `file:path` 或 `github:owner/repo[#ref]`；GitHub
        来源默认关闭，需设置 `LIRI_ALLOW_GITHUB_PACKS=1`
        开发开关，并经宿主安全拉取与签名校验。
      </p>
      <input
        aria-label="扩展来源"
        value={source}
        onChange={(event) => {
          setSource(event.target.value);
          setInspection(null);
          setConfirmed(false);
          setStatus(null);
          setError(null);
        }}
        placeholder="file:extensions/my-pack 或 github:owner/repo#v1.0.0"
        className="w-full rounded border border-gray-200 p-1.5 dark:border-gray-700 dark:bg-gray-800"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void inspect()}
          className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 disabled:opacity-50 dark:border-gray-700"
        >
          检查来源
        </button>
        <button
          type="button"
          disabled={busy || !inspection || !confirmed}
          title={
            !inspection
              ? "请先检查来源"
              : !confirmed
                ? "请先确认能力与权限"
                : undefined
          }
          onClick={() => void install()}
          className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 disabled:opacity-50 dark:border-gray-700"
        >
          {busy ? "安装中…" : "确认安装并启用"}
        </button>
      </div>
      {inspection && (
        <div
          data-testid="extension-source-inspection"
          className="mt-2 rounded border border-gray-100 p-2 dark:border-gray-700"
        >
          <div>
            {inspection.name} v{inspection.version}（{inspection.id}）
          </div>
          <div>
            来源徽章：{inspection.publisher === "openliri" ? "官方" : "社区"} ·
            发布者：{inspection.publisher ?? "未声明"} · 签名：
            {inspection.signature === "present" ? "已声明" : "缺失"}
          </div>
          <div>
            能力：{inspection.capabilities.join("、") || "无"} · 权限：
            {inspection.permissions.join("、") || "无额外权限"}
          </div>
          <label className="mt-2 flex items-center gap-1">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            我已确认以上能力与权限
          </label>
        </div>
      )}
      {status && (
        <p role="status" className="mt-2 text-green-600">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-600">
          {error}
        </p>
      )}
    </section>
  );
}
