/**
 * 大文本预览分页加载：
 * - 首块内容来自 FilePreview（后端默认最多返回 1MB）；
 * - 后端返回 truncated + nextOffset 时，可按偏移继续请求 /api/file/read 并追加；
 * - 路径 / 首块内容变化时重置追加内容与分页游标。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { httpLegacy as http } from "../services/httpClient";
import { handleClientError } from "../utils/handleError";

/** 距底部多少像素内触发自动加载下一页 */
export const SCROLL_BOTTOM_THRESHOLD_PX = 48;

/** 滚动容器是否已接近底部（大文本预览自动加载下一页） */
export function isPreviewScrolledToBottom(el: HTMLElement): boolean {
  return (
    el.scrollTop + el.clientHeight >=
    el.scrollHeight - SCROLL_BOTTOM_THRESHOLD_PX
  );
}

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
  const generationRef = useRef(0);
  const loadingRef = useRef(false);

  useEffect(() => {
    generationRef.current += 1;
    loadingRef.current = false;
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
    if (nextOffset === null || loadingMore || loadingRef.current) return;
    const generation = generationRef.current;
    loadingRef.current = true;
    setLoadingMore(true);
    setFailed(false);
    try {
      const chunk = await http.get<{
        content: string;
        truncated?: boolean;
        nextOffset?: number | null;
      }>("/api/file/read", {
        params: { path, offset: nextOffset },
      });
      if (generationRef.current !== generation) return;
      setExtra((prev) => prev + (chunk.content ?? ""));
      setNextOffset(
        chunk.truncated &&
          typeof chunk.nextOffset === "number" &&
          chunk.nextOffset > nextOffset
          ? chunk.nextOffset
          : null,
      );
    } catch (err) {
      if (generationRef.current !== generation) return;
      handleClientError(err, {
        module: "hooks:usePreviewPaging",
        action: "loadMore",
      });
      setFailed(true);
    } finally {
      if (generationRef.current === generation) {
        loadingRef.current = false;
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
