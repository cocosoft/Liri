/**
 * Markdown 本地图片（带鉴权读取）
 *
 * 本地图片走 /api/file/stream + http 鉴权头读取为 Blob，再生成 object URL 展示，
 * 避免配置 LIRI_API_SECRET 时直连 /api/file/html/ 因缺少鉴权头 401 裂图；
 * 远程 URL 仍直接使用原地址渲染。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { http } from "../../../services/httpClient";
import { handleClientError } from "../../../utils/handleError";

const IMG_CLASS =
  "max-w-full h-auto rounded-lg my-2 cursor-pointer hover:opacity-90 transition-opacity";

interface MarkdownLocalImageProps {
  /** 原解析结果（远程 URL / 本地直链 URL，用于无本地路径时的直接展示） */
  resolvedSrc: string;
  /** 本地文件绝对路径；null 表示远程或无法解析为本地文件 */
  localPath: string | null;
  alt: string;
  onClick?: () => void;
}

export default function MarkdownLocalImage({
  resolvedSrc,
  localPath,
  alt,
  onClick,
}: MarkdownLocalImageProps) {
  const { t } = useTranslation();
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [remoteFailed, setRemoteFailed] = useState(false);

  useEffect(() => {
    setRemoteFailed(false);
  }, [resolvedSrc]);

  useEffect(() => {
    if (!localPath) {
      setObjectUrl(null);
      setFailed(false);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setObjectUrl(null);
    setFailed(false);

    async function load() {
      try {
        const res = await http.get<Blob>(
          `/api/file/stream?path=${encodeURIComponent(localPath!)}`,
          { responseType: "blob" },
        );
        if (res.ok === false) {
          throw new Error(res.error?.message || "load local image failed");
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
        setObjectUrl(url);
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:MarkdownLocalImage",
          action: "loadLocalImage",
        });
        setFailed(true);
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL?.(createdUrl);
    };
  }, [localPath]);

  if (localPath) {
    if (failed) {
      return <span className="text-gray-700 dark:text-gray-300">{alt}</span>;
    }
    if (objectUrl) {
      return (
        <img
          src={objectUrl}
          alt={alt}
          className={IMG_CLASS}
          onClick={onClick}
          onError={(e) => {
            (e.target as HTMLImageElement).style.display = "none";
          }}
        />
      );
    }
    return (
      <span
        role="status"
        className="inline-block my-2 text-xs text-gray-400 dark:text-gray-500"
      >
        {alt || t("common.loading", "加载中...")}
      </span>
    );
  }

  if (remoteFailed) {
    return <span className="text-gray-700 dark:text-gray-300">{alt}</span>;
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      className={IMG_CLASS}
      loading="lazy"
      onClick={onClick}
      onError={() => {
        // 加载失败时降级为 alt 文本（对齐 dsh：failed image loads show alt text）
        setRemoteFailed(true);
      }}
    />
  );
}
