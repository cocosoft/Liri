import { useRef, useState } from "react";
import type { OfficePdfOverlayInfo } from "../../types/office";
import {
  mapPdfRectToPercent,
  type PdfPageViewport,
} from "./PdfFormOverlayLayer";
import {
  clampOverlayToPage,
  computeGroupBoxCenter,
  isBoxOutOfPage,
  overlayBox,
  overlayPageOverflow,
  pdfPageSizeFromViewport,
} from "./pdfOverlayBox";

function viewportDeltaToPdfDelta(
  deltaCssX: number,
  deltaCssY: number,
  viewport: PdfPageViewport,
  pageCssWidth: number,
): { dx: number; dy: number } {
  if (
    pageCssWidth <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { dx: 0, dy: 0 };
  }
  const scale = viewport.width / pageCssWidth;
  const dvx = deltaCssX * scale;
  const dvy = deltaCssY * scale;
  const t =
    viewport.transform.length >= 6
      ? viewport.transform
      : [1, 0, 0, -1, 0, viewport.height];
  const a = t[0]!;
  const b = t[1]!;
  const c = t[2]!;
  const d = t[3]!;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-6) {
    return { dx: 0, dy: 0 };
  }
  return {
    dx: (d * dvx - c * dvy) / det,
    dy: (-b * dvx + a * dvy) / det,
  };
}

function canResizeOverlay(overlay: OfficePdfOverlayInfo): boolean {
  const action = overlay.action.toLowerCase();
  return action !== "text_overlay" && action !== "text";
}

function canRotateOverlay(overlay: OfficePdfOverlayInfo): boolean {
  const action = overlay.action.toLowerCase();
  return (
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "image_overlay" ||
    action === "image"
  );
}

interface OverlayDragState {
  revision: number;
  startClientX: number;
  startClientY: number;
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  moved: boolean;
  groupRevisions?: number[];
}

interface OverlayResizeState {
  revision: number;
  startClientX: number;
  startClientY: number;
  startWidth: number;
  startHeight: number;
  width: number;
  height: number;
  moved: boolean;
  groupRevisions?: number[];
  groupFactor?: number;
}

interface OverlayRotateState {
  revision: number;
  startClientX: number;
  startRotation: number;
  delta: number;
  moved: boolean;
  groupRevisions?: number[];
}

/** 在 PDF 页面叠加层上渲染可选中/拖动/删除的叠加对象热区。 */
export function PdfOverlayLayer({
  pageNumber,
  pageViewport,
  pageCssWidth,
  overlays,
  selectedRevision = null,
  selectedRevisions,
  onSelect,
  onMoveCommit,
  onMoveGroupCommit,
  onResizeCommit,
  onResizeGroupCommit,
  onRotateCommit,
  onRotateGroupCommit,
  onDelete,
}: {
  pageNumber: number;
  pageViewport: PdfPageViewport | null;
  pageCssWidth: number;
  overlays: OfficePdfOverlayInfo[];
  selectedRevision?: number | null;
  selectedRevisions?: number[];
  onSelect?: (revision: number, additive?: boolean) => void;
  onMoveCommit?: (revision: number, x: number, y: number) => void;
  onMoveGroupCommit?: (
    revisions: number[],
    dx: number,
    dy: number,
  ) => void;
  onResizeCommit?: (revision: number, width: number, height: number) => void;
  onResizeGroupCommit?: (revisions: number[], factor: number) => void;
  onRotateCommit?: (revision: number, rotation: number) => void;
  onRotateGroupCommit?: (revisions: number[], delta: number) => void;
  onDelete?: (revision: number) => void;
}) {
  const selectedSet = new Set(
    selectedRevisions ?? (selectedRevision !== null ? [selectedRevision] : []),
  );
  const [drag, setDrag] = useState<OverlayDragState | null>(null);
  const dragRef = useRef<OverlayDragState | null>(null);
  dragRef.current = drag;
  const [resize, setResize] = useState<OverlayResizeState | null>(null);
  const resizeRef = useRef<OverlayResizeState | null>(null);
  resizeRef.current = resize;
  const [rotateDrag, setRotateDrag] = useState<OverlayRotateState | null>(
    null,
  );
  const rotateDragRef = useRef<OverlayRotateState | null>(null);
  rotateDragRef.current = rotateDrag;
  if (!pageViewport) return null;
  const pageOverlays = overlays.filter(
    (overlay) => overlay.page === pageNumber,
  );
  if (pageOverlays.length === 0) return null;
  const pageSize = pdfPageSizeFromViewport(pageViewport);

  const handlePointerDown = (
    overlay: OfficePdfOverlayInfo,
    box: ReturnType<typeof overlayBox>,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    event.stopPropagation();
    const additive =
      event.ctrlKey || event.metaKey || event.shiftKey;
    if (additive) onSelect?.(overlay.revision, true);
    else if (!selectedSet.has(overlay.revision)) {
      onSelect?.(overlay.revision);
    }
    if (event.button !== undefined && event.button !== 0) return;
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const groupRevisions =
      !additive && selectedSet.has(overlay.revision) && selectedSet.size > 1
        ? Array.from(selectedSet)
        : undefined;
    const next: OverlayDragState = {
      revision: overlay.revision,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: box.x,
      startY: box.y,
      dx: 0,
      dy: 0,
      moved: false,
      ...(groupRevisions ? { groupRevisions } : {}),
    };
    dragRef.current = next;
    setDrag(next);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = dragRef.current;
    if (!current) return;
    event.stopPropagation();
    const rawDelta = viewportDeltaToPdfDelta(
      event.clientX - current.startClientX,
      event.clientY - current.startClientY,
      pageViewport,
      pageCssWidth,
    );
    const groupRevisions = current.groupRevisions;
    const selectedBoxes = overlays
      .filter((item) =>
        groupRevisions
          ? groupRevisions.includes(item.revision)
          : item.revision === current.revision,
      )
      .map((item) => overlayBox(item));
    let dx = rawDelta.dx;
    let dy = rawDelta.dy;
    if (selectedBoxes.length > 0) {
      const minX = Math.min(...selectedBoxes.map((item) => item.x));
      const maxX = Math.max(
        ...selectedBoxes.map((item) => item.x + item.width),
      );
      const minY = Math.min(...selectedBoxes.map((item) => item.y));
      const maxY = Math.max(
        ...selectedBoxes.map((item) => item.y + item.height),
      );
      const minDx = -minX;
      const maxDx = pageSize.width - maxX;
      const minDy = -minY;
      const maxDy = pageSize.height - maxY;
      dx =
        minDx > maxDx
          ? 0
          : Math.min(Math.max(dx, minDx), maxDx);
      dy =
        minDy > maxDy
          ? 0
          : Math.min(Math.max(dy, minDy), maxDy);
    }
    const next = {
      ...current,
      dx,
      dy,
      moved: Math.hypot(dx, dy) > 1,
    };
    dragRef.current = next;
    setDrag(next);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = dragRef.current;
    if (!current) return;
    event.stopPropagation();
    if (typeof event.currentTarget.releasePointerCapture === "function") {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDrag(null);
    if (current.moved) {
      if (
        current.groupRevisions &&
        current.groupRevisions.length > 1 &&
        onMoveGroupCommit
      ) {
        onMoveGroupCommit(current.groupRevisions, current.dx, current.dy);
      } else {
        onMoveCommit?.(
          current.revision,
          Math.round(current.startX + current.dx),
          Math.round(current.startY + current.dy),
        );
      }
    }
  };

  const handleResizePointerDown = (
    overlay: OfficePdfOverlayInfo,
    box: ReturnType<typeof overlayBox>,
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    event.stopPropagation();
    if (!selectedSet.has(overlay.revision)) onSelect?.(overlay.revision);
    if (event.button !== undefined && event.button !== 0) return;
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const groupRevisions =
      selectedSet.has(overlay.revision) && selectedSet.size > 1
        ? Array.from(selectedSet)
        : undefined;
    const next: OverlayResizeState = {
      revision: overlay.revision,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startWidth: box.width,
      startHeight: box.height,
      width: box.width,
      height: box.height,
      moved: false,
      ...(groupRevisions ? { groupRevisions, groupFactor: 1 } : {}),
    };
    resizeRef.current = next;
    setResize(next);
  };

  const handleResizePointerMove = (
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    const current = resizeRef.current;
    if (!current) return;
    event.stopPropagation();
    const { dx, dy } = viewportDeltaToPdfDelta(
      event.clientX - current.startClientX,
      event.clientY - current.startClientY,
      pageViewport,
      pageCssWidth,
    );
    let width = Math.max(8, current.startWidth + dx);
    // PDF y 轴向上，视口向下拖动对应高度增加
    let height = Math.max(8, current.startHeight - dy);
    if (event.shiftKey && current.startWidth > 0 && current.startHeight > 0) {
      const scaleX = width / current.startWidth;
      const scaleY = height / current.startHeight;
      const dominant =
        Math.abs(scaleX - 1) >= Math.abs(scaleY - 1) ? scaleX : scaleY;
      const minScale = Math.max(
        8 / current.startWidth,
        8 / current.startHeight,
      );
      const scale = Math.max(dominant, minScale);
      width = current.startWidth * scale;
      height = current.startHeight * scale;
    }
    let factor =
      current.startWidth > 0
        ? Math.max(0.05, width / current.startWidth)
        : 1;
    const targetOverlay = overlays.find(
      (overlay) => overlay.revision === current.revision,
    );
    if (current.groupRevisions && targetOverlay) {
      const centers = new Map<number, { cx: number; cy: number }>();
      for (const revision of current.groupRevisions) {
        const item = overlays.find(
          (overlay) => overlay.revision === revision,
        );
        if (!item || centers.has(item.page)) continue;
        const center = computeGroupBoxCenter(
          overlays.filter(
            (overlay) =>
              overlay.page === item.page &&
              current.groupRevisions!.includes(overlay.revision),
          ),
        );
        if (center) centers.set(item.page, center);
      }
      let maxFactor = Number.POSITIVE_INFINITY;
      for (const revision of current.groupRevisions) {
        const item = overlays.find(
          (overlay) => overlay.revision === revision,
        );
        if (!item) continue;
        const center = centers.get(item.page);
        if (!center) continue;
        const box = overlayBox(item);
        const leftDelta = box.x - center.cx;
        const rightDelta = box.x + box.width - center.cx;
        const bottomDelta = box.y - center.cy;
        const topDelta = box.y + box.height - center.cy;
        if (leftDelta < -1e-6) {
          maxFactor = Math.min(maxFactor, center.cx / -leftDelta);
        }
        if (rightDelta > 1e-6) {
          maxFactor = Math.min(
            maxFactor,
            (pageSize.width - center.cx) / rightDelta,
          );
        }
        if (bottomDelta < -1e-6) {
          maxFactor = Math.min(maxFactor, center.cy / -bottomDelta);
        }
        if (topDelta > 1e-6) {
          maxFactor = Math.min(
            maxFactor,
            (pageSize.height - center.cy) / topDelta,
          );
        }
      }
      if (Number.isFinite(maxFactor)) {
        factor = Math.min(factor, Math.max(0.05, maxFactor));
      }
      factor = Math.max(0.05, factor);
    } else if (targetOverlay) {
      const box = overlayBox(targetOverlay);
      width = Math.min(
        width,
        Math.max(8, pageSize.width - box.x),
      );
      height = Math.min(
        height,
        Math.max(8, pageSize.height - box.y),
      );
    }
    const next = {
      ...current,
      width,
      height,
      ...(current.groupRevisions ? { groupFactor: factor } : {}),
      moved: Math.abs(width - current.startWidth) > 1 || Math.abs(height - current.startHeight) > 1,
    };
    resizeRef.current = next;
    setResize(next);
  };

  const handleResizePointerUp = (
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    const current = resizeRef.current;
    if (!current) return;
    event.stopPropagation();
    if (typeof event.currentTarget.releasePointerCapture === "function") {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    resizeRef.current = null;
    setResize(null);
    if (current.moved) {
      if (
        current.groupRevisions &&
        current.groupRevisions.length > 1 &&
        onResizeGroupCommit
      ) {
        onResizeGroupCommit(
          current.groupRevisions,
          Math.round((current.groupFactor ?? 1) * 1000) / 1000,
        );
      } else {
        onResizeCommit?.(
          current.revision,
          Math.max(8, Math.round(current.width)),
          Math.max(8, Math.round(current.height)),
        );
      }
    }
  };

  const handleRotatePointerDown = (
    overlay: OfficePdfOverlayInfo,
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    event.stopPropagation();
    if (!selectedSet.has(overlay.revision)) {
      onSelect?.(overlay.revision);
    }
    if (event.button !== undefined && event.button !== 0) return;
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const startRotation = overlay.rotation ?? 0;
    const groupRevisions =
      selectedSet.has(overlay.revision) && selectedSet.size > 1
        ? Array.from(selectedSet)
        : undefined;
    const next: OverlayRotateState = {
      revision: overlay.revision,
      startClientX: event.clientX,
      startRotation,
      delta: 0,
      moved: false,
      ...(groupRevisions ? { groupRevisions } : {}),
    };
    rotateDragRef.current = next;
    setRotateDrag(next);
  };

  const handleRotatePointerMove = (
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    const current = rotateDragRef.current;
    if (!current) return;
    event.stopPropagation();
    let delta = (event.clientX - current.startClientX) * 0.5;
    if (event.shiftKey) {
      if (current.groupRevisions) {
        delta = Math.round(delta / 15) * 15;
      } else {
        const target = Math.round((current.startRotation + delta) / 15) * 15;
        delta = target - current.startRotation;
      }
    }
    const selected = overlays.filter((overlay) =>
      current.groupRevisions
        ? current.groupRevisions.includes(overlay.revision)
        : overlay.revision === current.revision,
    );
    if (selected.length > 0) {
      const overflowFor = (rotationDelta: number) =>
        selected.reduce((sum, overlay) => {
          const rotation =
            (((overlay.rotation ?? 0) + rotationDelta) % 360 + 360) % 360;
          return (
            sum +
            overlayPageOverflow(overlayBox(overlay), pageSize, rotation)
          );
        }, 0);
      const currentOverflow = overflowFor(current.delta);
      const nextOverflow = overflowFor(delta);
      if (nextOverflow > currentOverflow + 1e-6) {
        return;
      }
    }
    const next = {
      ...current,
      delta,
      moved: Math.abs(delta) > 0.5,
    };
    rotateDragRef.current = next;
    setRotateDrag(next);
  };

  const handleRotatePointerUp = (
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    const current = rotateDragRef.current;
    if (!current) return;
    event.stopPropagation();
    if (typeof event.currentTarget.releasePointerCapture === "function") {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    rotateDragRef.current = null;
    setRotateDrag(null);
    if (current.moved) {
      if (
        current.groupRevisions &&
        current.groupRevisions.length > 1 &&
        onRotateGroupCommit
      ) {
        onRotateGroupCommit(
          current.groupRevisions,
          Math.round(current.delta * 10) / 10,
        );
      } else {
        const rotation =
          (((current.startRotation + current.delta) % 360) + 360) % 360;
        onRotateCommit?.(
          current.revision,
          Math.round(rotation * 10) / 10,
        );
      }
    }
  };

  const groupResizeCenters = new Map<
    number,
    { cx: number; cy: number } | null
  >();
  if (resize?.groupRevisions?.length) {
    for (const overlay of overlays) {
      if (
        !resize.groupRevisions.includes(overlay.revision) ||
        groupResizeCenters.has(overlay.page)
      ) {
        continue;
      }
      groupResizeCenters.set(
        overlay.page,
        computeGroupBoxCenter(
          overlays.filter(
            (item) =>
              item.page === overlay.page &&
              resize.groupRevisions!.includes(item.revision),
          ),
        ),
      );
    }
  }

  return (
    <>
      {pageOverlays.map((overlay) => {
        const box = overlayBox(overlay);
        const isDragging = drag?.revision === overlay.revision;
        const isResizing =
          resize?.revision === overlay.revision ||
          Boolean(resize?.groupRevisions?.includes(overlay.revision));
        const resizeFactor =
          isResizing && resize?.groupRevisions
            ? (resize.groupFactor ?? 1)
            : isResizing
              ? 1
              : 1;
        const selected = selectedSet.has(overlay.revision);
        const dragOffset =
          drag && (isDragging || drag.groupRevisions?.includes(overlay.revision))
            ? drag
            : null;
        let x = box.x + (dragOffset ? dragOffset.dx : 0);
        let y = box.y + (dragOffset ? dragOffset.dy : 0);
        let width = box.width;
        let height = box.height;
        if (isResizing && resize) {
          if (resize.groupRevisions) {
            const groupCenter = groupResizeCenters.get(overlay.page) ?? null;
            if (groupCenter) {
              x =
                groupCenter.cx +
                (box.x - groupCenter.cx) * resizeFactor;
              y =
                groupCenter.cy +
                (box.y - groupCenter.cy) * resizeFactor;
            }
            width = box.width * resizeFactor;
            height = box.height * resizeFactor;
          } else {
            width = resize.width;
            height = resize.height;
          }
        }
        const isRotating =
          rotateDrag?.revision === overlay.revision ||
          Boolean(
            rotateDrag?.groupRevisions?.includes(overlay.revision),
          );
        const rotation = isRotating
          ? (((overlay.rotation ?? 0) + rotateDrag!.delta) % 360 + 360) %
            360
          : (overlay.rotation ?? 0);
        const outOfBounds = isBoxOutOfPage(
          { x, y, width, height },
          pageSize,
          rotation,
        );
        const mapped = mapPdfRectToPercent(
          { x, y, width, height },
          pageViewport,
        );
        const style: React.CSSProperties = {
          left: `${mapped.left}%`,
          top: `${mapped.top}%`,
          width: `${mapped.width}%`,
          height: `${mapped.height}%`,
          ...(rotation
            ? {
                transform: `rotate(${-rotation}deg)`,
                transformOrigin: "0% 100%",
              }
            : {}),
        };
        const counterRotateStyle: React.CSSProperties | undefined = rotation
          ? { transform: `rotate(${rotation}deg)` }
          : undefined;
        return (
          <div
            key={`overlay-${overlay.revision}`}
            data-testid={`pdf-overlay-${overlay.revision}`}
            data-selected={selected ? true : undefined}
            data-out-of-bounds={outOfBounds ? true : undefined}
            title={`#${overlay.revision} ${overlay.action}（拖动移动）${outOfBounds ? " · 超出页面边界" : ""}`}
            className={`absolute z-[6] cursor-move rounded-sm border border-dashed select-none ${
              selected
                ? "z-[7] border-2 border-blue-600 bg-blue-500/10"
                : "border-blue-400/60 bg-blue-400/5 hover:border-blue-500"
            }`}
            style={style}
            onPointerDown={(event) =>
              handlePointerDown(overlay, box, event)
            }
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={() => {
              dragRef.current = null;
              setDrag(null);
            }}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {outOfBounds && (
              <button
                type="button"
                data-testid={`pdf-overlay-out-of-bounds-${overlay.revision}`}
                title="超出页面边界，点击移回页面内"
                aria-label="超出页面边界，点击移回页面内"
                style={counterRotateStyle}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  const clamped = clampOverlayToPage(
                    box,
                    pageSize,
                    rotation,
                  );
                  onMoveCommit?.(
                    overlay.revision,
                    Math.round(clamped.x),
                    Math.round(clamped.y),
                  );
                }}
                className="absolute -bottom-2 -left-2 z-20 flex h-4 w-4 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white shadow hover:bg-amber-600"
              >
                !
              </button>
            )}
            {selected && (
              <>
                <button
                  type="button"
                  data-testid={`pdf-overlay-delete-${overlay.revision}`}
                  aria-label={`删除叠加对象 #${overlay.revision}`}
                  style={counterRotateStyle}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onDelete?.(overlay.revision);
                  }}
                  className="absolute -right-2 -top-2 z-20 flex h-4 w-4 items-center justify-center rounded-full bg-red-600 text-[10px] leading-none text-white shadow"
                >
                  ×
                </button>
                {canRotateOverlay(overlay) && (
                  <span
                    role="presentation"
                    data-testid={`pdf-overlay-rotate-handle-${overlay.revision}`}
                    title="拖动旋转（Shift 吸附 15°）"
                    style={counterRotateStyle}
                    onPointerDown={(event) =>
                      handleRotatePointerDown(overlay, event)
                    }
                    onPointerMove={handleRotatePointerMove}
                    onPointerUp={handleRotatePointerUp}
                    onPointerCancel={() => {
                      rotateDragRef.current = null;
                      setRotateDrag(null);
                    }}
                    className="absolute -top-5 left-1/2 z-20 h-3 w-3 -translate-x-1/2 cursor-grab rounded-full border border-white bg-blue-600 shadow"
                  />
                )}
                {canRotateOverlay(overlay) && (
                  <button
                    type="button"
                    data-testid={`pdf-overlay-rotate-${overlay.revision}`}
                    aria-label={`旋转叠加对象 #${overlay.revision}`}
                    title="旋转 15°（Shift 点击反向）"
                    style={counterRotateStyle}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      const delta = event.shiftKey ? -15 : 15;
                      const next =
                        (((overlay.rotation ?? 0) + delta) % 360 + 360) % 360;
                      onRotateCommit?.(overlay.revision, next);
                    }}
                    className="absolute -left-2 -top-2 z-20 flex h-4 w-4 items-center justify-center rounded-full bg-blue-600 text-[10px] leading-none text-white shadow"
                  >
                    ↻
                  </button>
                )}
                {canResizeOverlay(overlay) && (
                <span
                  role="presentation"
                  data-testid={`pdf-overlay-resize-${overlay.revision}`}
                  title="拖动调整大小"
                  style={counterRotateStyle}
                  onPointerDown={(event) =>
                    handleResizePointerDown(overlay, box, event)
                  }
                  onPointerMove={handleResizePointerMove}
                  onPointerUp={handleResizePointerUp}
                  onPointerCancel={() => {
                    resizeRef.current = null;
                    setResize(null);
                  }}
                  className="absolute -bottom-1.5 -right-1.5 z-20 h-3 w-3 cursor-se-resize rounded-sm border border-white bg-blue-600 shadow"
                />
                )}
              </>
            )}
          </div>
        );
      })}
    </>
  );
}
