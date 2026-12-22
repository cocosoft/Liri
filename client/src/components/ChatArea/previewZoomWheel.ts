/**
 * 预览区 Ctrl/Cmd + 滚轮缩放步进（与工具栏 ±10% 一致，范围 25%–400%）。
 */

import { PREVIEW_ZOOM_MAX, PREVIEW_ZOOM_MIN } from "../../stores/officeStore";

export function computeWheelZoom(currentZoom: number, deltaY: number): number {
  const base =
    Number.isFinite(currentZoom) && currentZoom > 0 ? currentZoom : 100;
  if (deltaY === 0) return base;
  const step = deltaY < 0 ? 10 : -10;
  return Math.max(PREVIEW_ZOOM_MIN, Math.min(PREVIEW_ZOOM_MAX, base + step));
}
