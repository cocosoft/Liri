/**
 * W5：HostBridge 宿主事件监听。
 *
 * 将 iframe 扩展发出的通知/插入上下文/热键意图接入宿主：
 * - 通知 → 全站唯一 toast 通道；
 * - composer 上下文 → 现有 composerBridge（按当前会话插入）；
 * - 热键 → 转发 `liri:extension-hotkey-trigger` 供宿主快捷键系统消费。
 */
import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { insertComposerText } from "@/lib/composerBridge";
import { matchesAccelerator, parseAccelerator } from "@/lib/extensionHotkeys";
import { useToastStore } from "@/stores/toastStore";

interface ExtensionNotificationDetail {
  extensionId?: unknown;
  title?: unknown;
  message?: unknown;
}
interface ExtensionContextDetail {
  extensionId?: unknown;
  type?: unknown;
  content?: unknown;
  filePath?: unknown;
  label?: unknown;
}

export function useExtensionHostEvents(): void {
  const navigate = useNavigate();
  useEffect(() => {
    const onNotification = (event: Event): void => {
      const detail = (event as CustomEvent<ExtensionNotificationDetail>).detail;
      const title =
        typeof detail?.title === "string" ? detail.title.trim() : "";
      const message =
        typeof detail?.message === "string" ? detail.message.trim() : "";
      if (!title && !message) return;
      const extensionId =
        typeof detail?.extensionId === "string"
          ? detail.extensionId
          : "extension";
      useToastStore
        .getState()
        .push(`${title || "扩展通知"} · ${extensionId}`, "info", message);
    };

    const onContext = (event: Event): void => {
      const detail = (event as CustomEvent<ExtensionContextDetail>).detail;
      if (!detail) return;
      const content =
        typeof detail.content === "string" ? detail.content.trim() : "";
      const filePath =
        typeof detail.filePath === "string" ? detail.filePath.trim() : "";
      const type = typeof detail.type === "string" ? detail.type : "context";
      const label =
        typeof detail.label === "string" && detail.label.trim()
          ? detail.label.trim()
          : type;
      const text = content || (filePath ? `[${label}] ${filePath}` : "");
      if (!text) return;
      insertComposerText(text);
    };

    const registeredHotkeys = new Map<
      string,
      { extensionId: string; accelerator: string }
    >();
    const onHotkey = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ extensionId?: unknown; accelerator?: unknown }>
      ).detail;
      const accelerator =
        typeof detail?.accelerator === "string"
          ? detail.accelerator.trim()
          : "";
      const extensionId =
        typeof detail?.extensionId === "string"
          ? detail.extensionId.trim()
          : "";
      if (!accelerator || !extensionId || !parseAccelerator(accelerator)) {
        return;
      }
      registeredHotkeys.set(accelerator, { extensionId, accelerator });
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      for (const hotkey of registeredHotkeys.values()) {
        if (!matchesAccelerator(event, hotkey.accelerator)) continue;
        event.preventDefault();
        window.dispatchEvent(
          new CustomEvent("liri:extension-hotkey-trigger", {
            detail: hotkey,
          }),
        );
        return;
      }
    };

    const onOpenArtifact = (event: Event): void => {
      const detail = (event as CustomEvent<{ targetExtensionId?: unknown }>)
        .detail;
      const targetExtensionId =
        typeof detail?.targetExtensionId === "string"
          ? detail.targetExtensionId.trim()
          : "";
      if (!targetExtensionId) return;
      const artifactId =
        typeof (detail as { artifactId?: unknown })?.artifactId === "string"
          ? (detail as { artifactId: string }).artifactId.trim()
          : "";
      const path =
        typeof (detail as { path?: unknown })?.path === "string"
          ? (detail as { path: string }).path.trim()
          : "";
      const query = new URLSearchParams();
      if (artifactId) query.set("artifactId", artifactId.slice(0, 200));
      if (path) query.set("path", path.slice(0, 500));
      const suffix = query.toString() ? `?${query.toString()}` : "";
      navigate(`/extensions/${encodeURIComponent(targetExtensionId)}${suffix}`);
    };

    window.addEventListener("liri:extension-notification", onNotification);
    window.addEventListener("liri:extension-composer-context", onContext);
    window.addEventListener("liri:extension-hotkey", onHotkey);
    window.addEventListener("liri:extension-open-artifact", onOpenArtifact);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("liri:extension-notification", onNotification);
      window.removeEventListener("liri:extension-composer-context", onContext);
      window.removeEventListener("liri:extension-hotkey", onHotkey);
      window.removeEventListener(
        "liri:extension-open-artifact",
        onOpenArtifact,
      );
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [navigate]);
}
