/**
 * W5：已安装 Workbench UI 扩展页面容器。
 *
 * 从 `/v1/app/info` 读取宿主已安装扩展 manifest，仅渲染已启用扩展；
 * iframe 使用独立 sandbox + 相对 UI 资源经宿主 `/v1/extensions/official/:id/ui/*` 托管。
 */
import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import ExtensionRuntime, {
  type ExtensionRuntimeManifest,
} from "@/extension/ExtensionRuntime";

interface AppInfoExtension {
  id: string;
  name?: string;
  moduleId: string;
  enabled?: boolean;
  state?: string;
  workbench?: ExtensionRuntimeManifest["workbench"];
}

export default function ExtensionPage() {
  const { extensionId = "" } = useParams<{ extensionId: string }>();
  const [extension, setExtension] = useState<AppInfoExtension | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch("/v1/app/info")
      .then((res) => res.json())
      .then((data: { extensions?: AppInfoExtension[] }) => {
        if (cancelled) return;
        const found = (data.extensions ?? []).find(
          (item) => item.id === extensionId,
        );
        if (!found) {
          setError(`扩展未安装: ${extensionId}`);
          return;
        }
        if (found.enabled === false || found.state === "installed") {
          setError(`扩展未启用: ${extensionId}`);
          return;
        }
        if (!found.workbench?.ui) {
          setError(`扩展缺少 UI 描述: ${extensionId}`);
          return;
        }
        setExtension(found);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [extensionId]);

  if (error) {
    return (
      <div role="alert" className="p-6 text-sm text-red-600">
        {error}
      </div>
    );
  }
  if (!extension) {
    return <div className="p-6 text-sm text-gray-500">加载扩展页面…</div>;
  }
  const ui = extension.workbench!.ui;
  const entry =
    typeof ui.entry === "string" && ui.entry.startsWith("/ui/")
      ? `/v1/extensions/official/${encodeURIComponent(extension.id)}${ui.entry}`
      : ui.entry;
  const manifest: ExtensionRuntimeManifest = {
    id: extension.id,
    moduleId: extension.moduleId,
    workbench: { ui: { ...ui, ...(entry ? { entry } : {}) } },
  };
  const allowedOrigin =
    typeof window !== "undefined" ? window.location.origin : undefined;
  return (
    <div className="h-full overflow-auto p-4">
      <h1 className="mb-2 text-base font-semibold">
        {extension.name ?? extension.id}
      </h1>
      <ExtensionRuntime manifest={manifest} allowedOrigin={allowedOrigin} />
    </div>
  );
}
