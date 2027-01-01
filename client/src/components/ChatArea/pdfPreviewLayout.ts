/** 页面渲染宽度下限（窄面板下仍保证可读） */
const MIN_PAGE_WIDTH = 240;
/** 容器左右内边距总和（与 p-3 的 12px×2 对齐） */
const PAGE_INSET = 24;
/** 单页画布像素上限（对齐 dsh：超高缩放/高分屏下降低栅格倍率，避免位图内存失控） */
export const PDF_MAX_RASTER_PIXELS = 16_777_216;

/**
 * 计算 PDF 页面的栅格倍率（cssScale × DPR，DPR 上限 2），并受 16M 像素上限约束。
 */
export function computePdfRasterScale(
  unscaledWidth: number,
  unscaledHeight: number,
  cssScale: number,
  devicePixelRatio: number,
): number {
  const safeCssScale = Number.isFinite(cssScale) && cssScale > 0 ? cssScale : 1;
  const dpr = Math.min(Math.max(devicePixelRatio || 1, 1), 2);
  const desired = safeCssScale * dpr;
  const area = Math.max(unscaledWidth * unscaledHeight, 1);
  const maxScale = Math.sqrt(PDF_MAX_RASTER_PIXELS / area);
  return Math.min(desired, maxScale);
}

/** 计算 PDF 页面渲染宽度：容器可用宽度 × 缩放比例，且不低于下限 */
export function computePdfPageWidth(
  containerWidth: number,
  contentZoom: number,
): number {
  const available = Math.max(containerWidth || 640, 320) - PAGE_INSET;
  const base = Math.max(MIN_PAGE_WIDTH, available);
  const zoom =
    Number.isFinite(contentZoom) && contentZoom > 0 ? contentZoom : 100;
  return Math.max(60, Math.round(base * (zoom / 100)));
}

export type PdfLoadFailureKind = "password" | "invalid" | "other";

/** 归类 PDF 加载失败：加密 / 非法格式 / 其他 */
export function classifyPdfLoadError(err: unknown): PdfLoadFailureKind {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name ?? "")
      : "";
  if (name === "PasswordException") return "password";
  if (name === "InvalidPDFException") return "invalid";
  return "other";
}

/**
 * 解析页码输入：仅接受正整数（超出总页数时夹取到末页），非法输入返回 null。
 */
export function parsePdfPageInput(
  raw: string,
  totalPages: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(Math.max(1, totalPages), value);
}

export interface PdfPageRect {
  page: number;
  top: number;
  bottom: number;
}

/**
 * 根据滚动视口中心点判定当前页：优先命中覆盖中心点的页，否则取纵向距离最近的一页。
 * rects 为空（尚未渲染出页面）时回退第 1 页。
 */
export function pickCurrentPdfPage(
  rects: readonly PdfPageRect[],
  viewportCenter: number,
): number {
  if (rects.length === 0) return 1;
  const containing = rects.find(
    (rect) => rect.top <= viewportCenter && rect.bottom >= viewportCenter,
  );
  if (containing) return containing.page;
  let nearest = rects[0]!;
  let minDistance = Math.abs(
    (nearest.top + nearest.bottom) / 2 - viewportCenter,
  );
  for (const rect of rects.slice(1)) {
    const distance = Math.abs((rect.top + rect.bottom) / 2 - viewportCenter);
    if (distance < minDistance) {
      nearest = rect;
      minDistance = distance;
    }
  }
  return nearest.page;
}
