/**
 * 大文本预览分页加载：
 * - 首块内容来自 FilePreview（后端默认最多返回 1MB）；
 * - 后端返回 truncated + nextOffset 时，可按偏移继续请求 /api/file/read 并追加；
 * - 路径 / 首块内容变化时重置追加内容与分页游标。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { httpLegacy as http } from "../services/httpClient";
import { handleClientError } from "../utils/handleError";

export interface PreviewPagingSource {
  path: string;
  content: string;
  truncated?: boolean;
  nextOffset?: number;
}

export interface PreviewPagingState {
  /** 已加载内容（首块 + 追加分块） */
  content: string;
  /** 下一块字节偏移；null 表示已全部加载 */
  nextOffset: number | null;
  loadingMore: boolean;
  failed: boolean;
  loadMore: () => Promise<void>;
}

export function usePreviewPaging(
  source: PreviewPagingSource,
): PreviewPagingState {
  const { path, content, truncated, nextOffset: initialNextOffset } = source;
  const [extra, setExtra] = useState("");
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const activePathRef = useRef(path);

  useEffect(() => {
    activePathRef.current = path;
    setExtra("");
    setFailed(false);
    setLoadingMore(false);
    setNextOffset(
      truncated && typeof initialNextOffset === "number"
        ? initialNextOffset
        : null,
    );
  }, [path, content, truncated, initialNextOffset]);

  const loadMore = useCallback(async () => {
    if (nextOffset === null || loadingMore) return;
    const requestedPath = path;
    setLoadingMore(true);
    setFailed(false);
    try {
      const chunk = await http.get<{
        content: string;
        truncated?: boolean;
        nextOffset?: number | null;
      }>("/api/file/read", {
        params: { path: requestedPath, offset: nextOffset },
      });
      if (activePathRef.current !== requestedPath) return;
      setExtra((prev) => prev + (chunk.content ?? ""));
      setNextOffset(
        chunk.truncated &&
          typeof chunk.nextOffset === "number" &&
          chunk.nextOffset > nextOffset
          ? chunk.nextOffset
          : null,
      );
    } catch (err) {
      if (activePathRef.current !== requestedPath) return;
      handleClientError(err, {
        module: "hooks:usePreviewPaging",
        action: "loadMore",
      });
      setFailed(true);
    } finally {
      if (activePathRef.current === requestedPath) {
        setLoadingMore(false);
      }
    }
  }, [path, nextOffset, loadingMore]);

  return {
    content: content + extra,
    nextOffset,
    loadingMore,
    failed,
    loadMore,
  };
}
