/**
 * 预览缩放锚点滚动计算（对标 dsh ZoomViewport 的指针/视口居中原位缩放）
 *
 * 缩放时保持锚点处的文档内容停留在视口中原位置：
 * newScroll = (oldScroll + anchorOffset) * (nextZoom / previousZoom) - anchorOffset
 */

export interface ZoomAnchor {
  /** 锚点相对滚动视口左上角的坐标（px） */
  x: number;
  y: number;
  scrollLeft: number;
  scrollTop: number;
  /** 缩放前的百分比（100 = 适应宽度） */
  zoom: number;
}

export interface ZoomScrollBounds {
  /** 最大可滚动水平距离（scrollWidth - clientWidth） */
  left: number;
  /** 最大可滚动垂直距离（scrollHeight - clientHeight） */
  top: number;
}

export function computeAnchoredScroll(
  anchor: ZoomAnchor,
  nextZoom: number,
  bounds: ZoomScrollBounds,
): { scrollLeft: number; scrollTop: number } {
  const previous =
    Number.isFinite(anchor.zoom) && anchor.zoom > 0 ? anchor.zoom : 100;
  const next =
    Number.isFinite(nextZoom) && nextZoom > 0 ? nextZoom : previous;
  const ratio = next / previous;
  const clamp = (value: number, max: number) =>
    Math.max(0, Math.min(Math.max(0, max), Math.round(value)));
  return {
    scrollLeft: clamp(
      (anchor.scrollLeft + anchor.x) * ratio - anchor.x,
      bounds.left,
    ),
    scrollTop: clamp(
      (anchor.scrollTop + anchor.y) * ratio - anchor.y,
      bounds.top,
    ),
  };
}
