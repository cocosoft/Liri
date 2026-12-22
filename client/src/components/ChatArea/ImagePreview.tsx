/**
 * ImagePreview — 图片预览（缩放 + 拖拽平移 + 加载失败态）
 * - 默认 Fit（contain）且不放大小于容器的图片；
 * - contentZoom 百分比按 Fit 基准缩放，超出容器时支持左键拖拽平移（更新滚动位置）；
 * - 复用办公模块预览缩放工具栏，聊天面板默认 100%。
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FilePreview } from "../../types";

import { computeWheelZoom } from "./previewZoomWheel";
import {
  computeAnchoredScroll,
  type ZoomAnchor,
} from "./previewZoomAnchor";

interface ImagePreviewProps {
  file: FilePreview;
  /** 缩放百分比（100 = Fit 适应容器且不放大） */
  contentZoom?: number;
  /** Ctrl/Cmd + 滚轮缩放回调（办公模块工具栏缩放；缺省不拦截滚轮） */
  onZoomChange?: (zoom: number) => void;
}

const CONTAINER_PADDING = 32;

/** 计算图片展示尺寸：先 Fit（不放大），再按百分比缩放 */
export function computeImageDisplaySize(
  naturalWidth: number,
  naturalHeight: number,
  containerWidth: number,
  containerHeight: number,
  contentZoom: number,
): { width: number; height: number } {
  const zoom =
    Number.isFinite(contentZoom) && contentZoom > 0 ? contentZoom : 100;
  const width = naturalWidth > 0 ? naturalWidth : 1;
  const height = naturalHeight > 0 ? naturalHeight : 1;
  const cw = containerWidth > 0 ? containerWidth : 640;
  const ch = containerHeight > 0 ? containerHeight : 480;
  const availW = Math.max(cw - CONTAINER_PADDING, 64);
  const availH = Math.max(ch - CONTAINER_PADDING, 64);
  const fitScale = Math.min(1, availW / width, availH / height);
  const scale = fitScale * (zoom / 100);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export default function ImagePreview({
  file,
  contentZoom = 100,
  onZoomChange,
}: ImagePreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [containerSize, setContainerSize] = useState({ w: 0, h: 0 });
  const [imageError, setImageError] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef({ active: false, x: 0, y: 0, left: 0, top: 0 });
  const pendingZoomAnchorRef = useRef<ZoomAnchor | null>(null);
  const previousZoomRef = useRef(contentZoom);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 || h > 0) setContainerSize({ w, h });
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [imageError]);

  /** Ctrl/Cmd + 滚轮缩放（需父级提供缩放回调，否则不拦截原滚轮） */
  useEffect(() => {
    if (!onZoomChange) return;
    const el = containerRef.current;
    if (!el) return;
    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const next = computeWheelZoom(contentZoom, event.deltaY);
      if (next !== contentZoom) {
        const rect = el.getBoundingClientRect();
        pendingZoomAnchorRef.current = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
          zoom: contentZoom,
        };
        onZoomChange(next);
      }
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [contentZoom, onZoomChange]);

  /** 缩放后保持锚点（滚轮指针 / 视口中心）处内容原位 */
  useLayoutEffect(() => {
    const previous = previousZoomRef.current;
    previousZoomRef.current = contentZoom;
    const pendingAnchor = pendingZoomAnchorRef.current;
    pendingZoomAnchorRef.current = null;
    if (previous === contentZoom) return;
    const el = containerRef.current;
    if (!el) return;
    const anchor: ZoomAnchor = pendingAnchor ?? {
      x: el.clientWidth / 2,
      y: el.clientHeight / 2,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      zoom: previous,
    };
    const next = computeAnchoredScroll(anchor, contentZoom, {
      left: el.scrollWidth - el.clientWidth,
      top: el.scrollHeight - el.clientHeight,
    });
    el.scrollLeft = next.scrollLeft;
    el.scrollTop = next.scrollTop;
  }, [contentZoom]);

  const size = natural
    ? computeImageDisplaySize(
        natural.w,
        natural.h,
        containerSize.w,
        containerSize.h,
        contentZoom,
      )
    : null;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (!el) return;
    if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) {
      return;
    }
    dragRef.current = {
      active: true,
      x: e.clientX,
      y: e.clientY,
      left: el.scrollLeft,
      top: el.scrollTop,
    };
    setDragging(true);
    el.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    const drag = dragRef.current;
    if (!el || !drag.active) return;
    el.scrollLeft = drag.left - (e.clientX - drag.x);
    el.scrollTop = drag.top - (e.clientY - drag.y);
  };

  const stopDragging = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (dragRef.current.active) {
      dragRef.current.active = false;
      setDragging(false);
      el?.releasePointerCapture?.(e.pointerId);
    }
  };

  if (imageError) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 text-gray-400 dark:text-gray-500">
        <div className="text-center">
          <svg
            className="w-12 h-12 mx-auto mb-2"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
            />
          </svg>
          <p className="text-sm">{t("chat.imageLoadFailed", "图片加载失败")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-testid="image-preview"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={stopDragging}
      onPointerCancel={stopDragging}
      className={`flex-1 overflow-auto bg-gray-100 dark:bg-neutral-900 p-4 office-preview-scroll ${
        dragging ? "cursor-grabbing select-none" : "cursor-grab"
      }`}
    >
      <div className="flex h-max min-h-full w-max min-w-full items-center justify-center">
        <img
          src={file.content}
          alt={file.name}
          draggable={false}
          onLoad={(e) => {
            const img = e.currentTarget;
            setNatural({
              w: img.naturalWidth || img.width,
              h: img.naturalHeight || img.height,
            });
          }}
          onError={() => setImageError(true)}
          style={
            size
              ? { width: `${size.width}px`, height: `${size.height}px` }
              : { maxWidth: "100%", maxHeight: "100%" }
          }
          className="select-none rounded-sm object-contain shadow-sm ring-1 ring-black/5"
        />
      </div>
    </div>
  );
}
