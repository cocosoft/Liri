/**
 * W5：已安装 Workbench UI 扩展页面容器。
 *
 * 从 `/v1/app/info` 读取宿主已安装扩展 manifest，仅渲染已启用扩展；
 * iframe 使用独立 sandbox + 相对 UI 资源经宿主 `/v1/extensions/official/:id/ui/*` 托管。
 */
import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import ExtensionRuntime, {
  type ExtensionRuntimeManifest,
} from "@/extension/ExtensionRuntime";
import {
  createDefaultHostBridgeTransport,
  handleHostBridgeRequest,
} from "@/extension/hostBridgeHost";
import { buildArtifactContextMessage } from "@/extension/artifactContext";
import { buildHotkeyTriggerMessage } from "@/extension/hotkeyEvent";
import { useRootStore } from "@/stores/root-store";

interface AppInfoExtension {
  id: string;
  name?: string;
  moduleId: string;
  enabled?: boolean;
  state?: string;
  capabilities?: unknown;
  permissions?: unknown;
  workbench?: ExtensionRuntimeManifest["workbench"];
}

export default function ExtensionPage() {
  const { extensionId = "" } = useParams<{ extensionId: string }>();
  const [searchParams] = useSearchParams();
  const artifactId = searchParams.get("artifactId") ?? "";
  const artifactPath = searchParams.get("path") ?? "";
  const [extension, setExtension] = useState<AppInfoExtension | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const currentSessionId = useRootStore(
    useShallow((state) => state.currentSessionId),
  );
  const transportRef = useRef(createDefaultHostBridgeTransport());

  useEffect(() => {
    if (!extension) return;
    const onMessage = (event: MessageEvent): void => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      // sandbox 无 allow-same-origin 时浏览器给出 opaque origin "null"；同源
      // 非 sandbox 场景允许当前 origin。source 已与目标 iframe 绑定。
      if (event.origin !== "null" && event.origin !== window.location.origin) {
        return;
      }
      void handleHostBridgeRequest(event.data, transportRef.current, {
        sessionId: currentSessionId ?? undefined,
        extensionId: extension.id,
        capabilities: Array.isArray(extension.capabilities)
          ? extension.capabilities.map(String)
          : [],
        theme: document.documentElement.classList.contains("dark")
          ? "dark"
          : "light",
      }).then((response) => {
        if (response) {
          frame.contentWindow?.postMessage(response, "*");
        }
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [extension, currentSessionId]);

  useEffect(() => {
    const onExtensionsUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<{ extensions?: unknown }>).detail;
      if (!Array.isArray(detail?.extensions)) return;
      const found = (detail.extensions as AppInfoExtension[]).find(
        (item) => item.id === extensionId,
      );
      if (!found) {
        iframeRef.current?.contentWindow?.postMessage(
          {
            kind: "liri-host-bridge-event",
            version: 1,
            event: "extension.close",
          },
          "*",
        );
        setExtension(null);
        setError(`扩展未安装: ${extensionId}`);
        return;
      }
      if (found.enabled === false) {
        iframeRef.current?.contentWindow?.postMessage(
          {
            kind: "liri-host-bridge-event",
            version: 1,
            event: "extension.close",
          },
          "*",
        );
        setExtension(null);
        setError(`扩展未启用: ${extensionId}`);
        return;
      }
      if (found.workbench?.ui) {
        setError(null);
        setExtension(found);
      }
    };
    window.addEventListener("liri:extensions-updated", onExtensionsUpdated);
    return () =>
      window.removeEventListener(
        "liri:extensions-updated",
        onExtensionsUpdated,
      );
  }, [extensionId]);

  useEffect(() => {
    if (!extension) return;
    const onHotkey = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ extensionId?: unknown; accelerator?: unknown }>
      ).detail;
      if (
        typeof detail?.extensionId !== "string" ||
        detail.extensionId !== extension.id
      ) {
        return;
      }
      const message = buildHotkeyTriggerMessage(detail.accelerator);
      if (message) {
        iframeRef.current?.contentWindow?.postMessage(message, "*");
      }
    };
    window.addEventListener("liri:extension-hotkey-trigger", onHotkey);
    return () =>
      window.removeEventListener("liri:extension-hotkey-trigger", onHotkey);
  }, [extension]);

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
        if (found.enabled === false) {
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
      <h1 className="mb-1 text-base font-semibold">
        {extension.name ?? extension.id}
      </h1>
      <p
        data-testid="extension-page-permissions"
        className="mb-2 text-xs text-gray-500 dark:text-gray-400"
      >
        能力：
        {Array.isArray(extension.capabilities) &&
        extension.capabilities.length > 0
          ? extension.capabilities.map(String).join("、")
          : "无"}
        {" · "}权限：
        {Array.isArray(extension.permissions) &&
        extension.permissions.length > 0
          ? extension.permissions.map(String).join("、")
          : "无额外权限"}
      </p>
      {(artifactId || artifactPath) && (
        <div
          data-testid="extension-artifact-context"
          className="mb-2 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-xs text-blue-800 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-200"
        >
          待打开产物：{artifactId || "未命名"}
          {artifactPath ? ` · ${artifactPath}` : ""}
        </div>
      )}
      <ExtensionRuntime
        manifest={manifest}
        allowedOrigin={allowedOrigin}
        iframeRef={iframeRef}
        onLoad={() => {
          const message = buildArtifactContextMessage(artifactId, artifactPath);
          if (message) {
            iframeRef.current?.contentWindow?.postMessage(message, "*");
          }
        }}
      />
    </div>
  );
}
