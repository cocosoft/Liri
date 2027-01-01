import type { OfficePdfOverlayInfo } from "../../types/office";

export interface PdfOverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 估算/读取叠加对象在 PDF 坐标中的热区矩形（缺省宽高与前端热区一致）。 */
export function overlayBox(overlay: OfficePdfOverlayInfo): PdfOverlayBox {
  const action = overlay.action.toLowerCase();
  const text = overlay.text ?? "";
  const fontSize = overlay.fontSize ?? (action === "stamp" ? 18 : 14);
  let width = overlay.width;
  let height = overlay.height;
  if (width === undefined || height === undefined) {
    if (action === "text_overlay" || action === "text") {
      width ??= Math.max(60, Array.from(text).length * fontSize * 0.8 + 8);
      height ??= fontSize * 1.5;
    } else if (action === "stamp") {
      width ??= 140;
      height ??= 60;
    } else if (action === "image_overlay" || action === "image") {
      width ??= 160;
      height ??= 120;
    } else if (action === "annotation" || action === "annotate") {
      width ??= 200;
      height ??= 30;
    } else {
      width ??= 120;
      height ??= 40;
    }
  }
  return {
    x: overlay.x ?? 72,
    y: overlay.y ?? 72,
    width,
    height,
  };
}

/** 从 scale=1 的 pdf.js viewport 推断 PDF 页面宽高（兼容 90/270 度旋转）。 */
export function pdfPageSizeFromViewport(viewport: {
  width: number;
  height: number;
  transform: number[];
}): { width: number; height: number } {
  const t = viewport.transform;
  const rotated =
    t.length >= 6 &&
    Math.abs(t[0] ?? 0) < 0.5 &&
    Math.abs(t[3] ?? 0) < 0.5 &&
    Math.abs(t[1] ?? 0) > 0.5 &&
    Math.abs(t[2] ?? 0) > 0.5;
  return rotated
    ? { width: viewport.height, height: viewport.width }
    : { width: viewport.width, height: viewport.height };
}

/** 计算叠加对象（含绕左下角旋转）的绝对包围盒。 */
export function computeOverlayBounds(
  box: PdfOverlayBox,
  rotation = 0,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const normalized = ((rotation % 360) + 360) % 360;
  if (Math.abs(normalized) < 1e-6) {
    return {
      minX: box.x,
      minY: box.y,
      maxX: box.x + box.width,
      maxY: box.y + box.height,
    };
  }
  const rad = (normalized * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners: Array<[number, number]> = [
    [0, 0],
    [box.width, 0],
    [box.width, box.height],
    [0, box.height],
  ];
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [u, v] of corners) {
    xs.push(box.x + u * cos - v * sin);
    ys.push(box.y + u * sin + v * cos);
  }
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

/** 判断矩形（含旋转）是否超出页面范围（容许 0.5pt 误差）。 */
export function isBoxOutOfPage(
  box: PdfOverlayBox,
  pageSize: { width: number; height: number },
  rotation = 0,
): boolean {
  const tolerance = 0.5;
  const bounds = computeOverlayBounds(box, rotation);
  return (
    bounds.minX < -tolerance ||
    bounds.minY < -tolerance ||
    bounds.maxX > pageSize.width + tolerance ||
    bounds.maxY > pageSize.height + tolerance
  );
}

/** 计算叠加对象超出页面的总溢出量（0 表示完全在页面内）。 */
export function overlayPageOverflow(
  box: PdfOverlayBox,
  pageSize: { width: number; height: number },
  rotation = 0,
): number {
  const bounds = computeOverlayBounds(box, rotation);
  return (
    Math.max(0, -bounds.minX) +
    Math.max(0, -bounds.minY) +
    Math.max(0, bounds.maxX - pageSize.width) +
    Math.max(0, bounds.maxY - pageSize.height)
  );
}

/** 将叠加对象（含旋转包围盒）夹取回页面范围内。 */
export function clampOverlayToPage(
  box: PdfOverlayBox,
  pageSize: { width: number; height: number },
  rotation = 0,
): { x: number; y: number } {
  const bounds = computeOverlayBounds(box, rotation);
  const localMinX = bounds.minX - box.x;
  const localMaxX = bounds.maxX - box.x;
  const localMinY = bounds.minY - box.y;
  const localMaxY = bounds.maxY - box.y;
  const minX = -localMinX;
  const maxX = pageSize.width - localMaxX;
  const minY = -localMinY;
  const maxY = pageSize.height - localMaxY;
  const x =
    minX > maxX
      ? 0
      : Math.min(Math.max(box.x, minX), maxX);
  const y =
    minY > maxY
      ? 0
      : Math.min(Math.max(box.y, minY), maxY);
  return { x, y };
}

export function computeGroupBoxCenter(
  overlays: OfficePdfOverlayInfo[],
): { cx: number; cy: number } | null {
  if (overlays.length === 0) return null;
  const boxes = overlays.map((overlay) => overlayBox(overlay));
  const minX = Math.min(...boxes.map((box) => box.x));
  const minY = Math.min(...boxes.map((box) => box.y));
  const maxX = Math.max(...boxes.map((box) => box.x + box.width));
  const maxY = Math.max(...boxes.map((box) => box.y + box.height));
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

export interface OverlayScalePatch {
  revision: number;
  patch: Record<string, unknown>;
}

export type OverlayAlignMode =
  | "left"
  | "center-x"
  | "right"
  | "top"
  | "center-y"
  | "bottom";

/** 按页计算多选叠加对象的对齐位置 patch（PDF 坐标 y 轴向上）。 */
export function computeAlignPatches(
  overlays: OfficePdfOverlayInfo[],
  mode: OverlayAlignMode,
): OverlayScalePatch[] {
  if (overlays.length === 0) return [];
  const byPage = new Map<string, OfficePdfOverlayInfo[]>();
  for (const overlay of overlays) {
    const key = String(overlay.page);
    const list = byPage.get(key) ?? [];
    list.push(overlay);
    byPage.set(key, list);
  }
  const result: OverlayScalePatch[] = [];
  for (const group of byPage.values()) {
    const boxes = group.map((overlay) => ({
      overlay,
      box: overlayBox(overlay),
    }));
    const minX = Math.min(...boxes.map((item) => item.box.x));
    const minY = Math.min(...boxes.map((item) => item.box.y));
    const maxX = Math.max(
      ...boxes.map((item) => item.box.x + item.box.width),
    );
    const maxY = Math.max(
      ...boxes.map((item) => item.box.y + item.box.height),
    );
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    for (const { overlay, box } of boxes) {
      const patch: Record<string, unknown> = {};
      if (mode === "left") patch.x = minX;
      else if (mode === "right") patch.x = maxX - box.width;
      else if (mode === "center-x") patch.x = centerX - box.width / 2;
      else if (mode === "bottom") patch.y = minY;
      else if (mode === "top") patch.y = maxY - box.height;
      else if (mode === "center-y") patch.y = centerY - box.height / 2;
      if (patch.x !== undefined) {
        patch.x = Math.round((patch.x as number) * 100) / 100;
      }
      if (patch.y !== undefined) {
        patch.y = Math.round((patch.y as number) * 100) / 100;
      }
      result.push({ revision: overlay.revision, patch });
    }
  }
  return result;
}

/** 围绕选中叠加对象包围盒中心计算缩放后的位置/尺寸/字号 patch（跨页时按页分别计算中心）。 */
export function computeGroupScalePatches(
  overlays: OfficePdfOverlayInfo[],
  factor: number,
): OverlayScalePatch[] {
  if (!Number.isFinite(factor) || factor <= 0 || overlays.length === 0) {
    return [];
  }
  const centersByPage = new Map<string, { cx: number; cy: number } | null>();
  const keys = Array.from(
    new Set(overlays.map((overlay) => String(overlay.page))),
  );
  for (const pageKey of keys) {
    centersByPage.set(
      pageKey,
      computeGroupBoxCenter(
        overlays.filter((overlay) => String(overlay.page) === pageKey),
      ),
    );
  }
  return overlays.map((overlay) => {
    const box = overlayBox(overlay);
    const center = centersByPage.get(String(overlay.page));
    const patch: Record<string, unknown> = {};
    if (overlay.width !== undefined) {
      patch.width = Math.max(8, Math.round(overlay.width * factor * 100) / 100);
    }
    if (overlay.height !== undefined) {
      patch.height = Math.max(8, Math.round(overlay.height * factor * 100) / 100);
    }
    if (overlay.fontSize !== undefined) {
      patch.font_size = Math.min(
        200,
        Math.max(4, Math.round(overlay.fontSize * factor * 100) / 100),
      );
    }
    const cx = center?.cx ?? box.x;
    const cy = center?.cy ?? box.y;
    patch.x = Math.round((cx + (box.x - cx) * factor) * 100) / 100;
    patch.y = Math.round((cy + (box.y - cy) * factor) * 100) / 100;
    return { revision: overlay.revision, patch };
  });
}
