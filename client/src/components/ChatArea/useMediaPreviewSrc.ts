/**
 * 音视频预览地址（鉴权配置下走带鉴权读取）
 *
 * <audio>/<video> 直连 /api/file/stream 无法携带 X-API-Key / Bearer 头：
 * - 已配置共享密钥或登录态时，直接经 http 带鉴权读取为 Blob URL 再播放（卸载释放）；
 * - 未配置时保持原有 staticUrl 直接流式播放；若直连加载失败（如桌面端后端开启了
 *   共享密钥而前端无密钥感知），再回退到带鉴权读取一次。
 */
import { useEffect, useState } from "react";
import { http } from "../../services/httpClient";
import { getApiSecret } from "../../services/backendUrl";
import { STORAGE_KEYS } from "../../constants/storage";
import { handleClientError } from "../../utils/handleError";
import type { FilePreview } from "../../types";

export function mediaPreviewNeedsAuth(): boolean {
  if (getApiSecret()) return true;
  if (typeof localStorage === "undefined") return false;
  try {
    return Boolean(localStorage.getItem(STORAGE_KEYS.authToken));
  } catch {
    // @ignore-catch — 存储不可用时按未配置鉴权处理
    return false;
  }
}

export function useMediaPreviewSrc(
  file: FilePreview,
  enabled: boolean,
): { src: string | null; failed: boolean; handleError: () => void } {
  const [src, setSrc] = useState<string | null>(() =>
    enabled && file.staticUrl && !mediaPreviewNeedsAuth()
      ? file.staticUrl
      : null,
  );
  const [failed, setFailed] = useState(false);
  /** 直连加载失败后回退带鉴权读取的文件路径（切换文件自动失效） */
  const [fallbackPath, setFallbackPath] = useState<string | null>(null);
  const needsAuth = mediaPreviewNeedsAuth();
  const directFailed = fallbackPath !== null && fallbackPath === file.path;
  const shouldFetchBlob = needsAuth || directFailed;

  useEffect(() => {
    if (!enabled) return;
    setFailed(false);
    if (!shouldFetchBlob) {
      setSrc(file.staticUrl ?? null);
      return;
    }
    if (!file.path) {
      setSrc(null);
      setFailed(true);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setSrc(null);

    async function load() {
      try {
        const res = await http.get<Blob>(
          `/api/file/stream?path=${encodeURIComponent(file.path)}`,
          { responseType: "blob" },
        );
        if (res.ok === false) {
          throw new Error(res.error?.message || "load media failed");
        }
        if (typeof URL.createObjectURL !== "function") {
          throw new Error("URL.createObjectURL unavailable");
        }
        const url = URL.createObjectURL(res.data as Blob);
        if (cancelled) {
          URL.revokeObjectURL?.(url);
          return;
        }
        createdUrl = url;
        setSrc(url);
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:useMediaPreviewSrc",
          action: "loadMedia",
        });
        setFailed(true);
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL?.(createdUrl);
    };
  }, [enabled, shouldFetchBlob, file.path, file.staticUrl]);

  const handleError = () => {
    if (!needsAuth && !directFailed && file.staticUrl && file.path) {
      setFallbackPath(file.path);
      return;
    }
    setFailed(true);
  };

  return { src, failed, handleError };
}
