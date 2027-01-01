import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OfficePdfOverlayInfo } from "../../types/office";

function normalizedColor(value: string | undefined): string {
  const raw = (value ?? "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : "#000000";
}

function commonNumber(
  overlays: OfficePdfOverlayInfo[],
  pick: (overlay: OfficePdfOverlayInfo) => number | undefined,
  fallback: number,
): string {
  const values = overlays.map((overlay) => pick(overlay) ?? fallback);
  if (values.length === 0) return "";
  return values.every((value) => Math.abs(value - values[0]!) < 1e-6)
    ? String(values[0])
    : "";
}

function supportsRotation(overlay: OfficePdfOverlayInfo): boolean {
  const action = overlay.action.toLowerCase();
  return (
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "image_overlay" ||
    action === "image"
  );
}

function supportsColor(overlay: OfficePdfOverlayInfo): boolean {
  const action = overlay.action.toLowerCase();
  return action !== "image_overlay" && action !== "image";
}

function supportsSize(overlay: OfficePdfOverlayInfo): boolean {
  const action = overlay.action.toLowerCase();
  return action !== "text_overlay" && action !== "text";
}

function commonOptionalNumber(
  overlays: OfficePdfOverlayInfo[],
  pick: (overlay: OfficePdfOverlayInfo) => number | undefined,
): string {
  const values = overlays.map(pick);
  if (values.length === 0 || values.some((value) => value === undefined)) {
    return "";
  }
  const first = values[0]!;
  return values.every((value) => Math.abs(value! - first) < 1e-6)
    ? String(first)
    : "";
}

/** 多选叠加对象的统一属性面板（批量透明度/旋转/颜色）。 */
export function PdfOverlayMultiInspector({
  overlays,
  onUpdate,
  onRotate,
  onScale,
  onAlign,
  onDuplicate,
  onDelete,
}: {
  overlays: OfficePdfOverlayInfo[];
  onUpdate: (patch: Record<string, unknown>) => void;
  onRotate?: (delta: number) => void;
  onScale?: (factor: number) => void;
  onAlign?: (
    mode: "left" | "center-x" | "right" | "top" | "center-y" | "bottom",
  ) => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [color, setColor] = useState(
    normalizedColor(overlays[0]?.color),
  );
  const [opacity, setOpacity] = useState(
    commonNumber(overlays, (item) => item.opacity, 1),
  );
  const [rotation, setRotation] = useState(
    commonNumber(overlays, (item) => item.rotation, 0),
  );
  const [width, setWidth] = useState(
    commonOptionalNumber(overlays, (item) => item.width),
  );
  const [height, setHeight] = useState(
    commonOptionalNumber(overlays, (item) => item.height),
  );

  useEffect(() => {
    setColor(normalizedColor(overlays[0]?.color));
    setOpacity(commonNumber(overlays, (item) => item.opacity, 1));
    setRotation(commonNumber(overlays, (item) => item.rotation, 0));
    setWidth(commonOptionalNumber(overlays, (item) => item.width));
    setHeight(commonOptionalNumber(overlays, (item) => item.height));
  }, [overlays]);

  const canRotate = overlays.every(supportsRotation);
  const canColor = overlays.every(supportsColor);
  const canSize = overlays.every(supportsSize);
  const commitNumber = (
    raw: string,
    min: number,
    max: number,
    patchKey: string,
  ) => {
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed)) return;
    const next = Math.min(max, Math.max(min, parsed));
    onUpdate({ [patchKey]: next });
  };
  const inputClass =
    "w-14 rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100";
  return (
    <div
      data-testid="pdf-overlay-multi-inspector"
      className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-md border border-gray-200 bg-white/95 px-2 py-1 text-[10px] text-gray-700 shadow-md dark:border-neutral-700 dark:bg-neutral-900/95 dark:text-gray-200"
    >
      <span className="font-medium text-blue-700 dark:text-blue-300">
        {t("office.pdfOverlayMultiSelected", "已选 {{count}} 个叠加对象", {
          count: overlays.length,
        })}
      </span>
      {canColor && (
        <label className="flex items-center gap-1">
          {t("office.editFieldColor", "颜色")}
          <input
            type="color"
            data-testid="pdf-overlay-multi-color"
            value={color}
            onChange={(event) => setColor(event.target.value)}
            onBlur={() => onUpdate({ color: normalizedColor(color) })}
            className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
          />
        </label>
      )}
      <label className="flex items-center gap-1">
        {t("office.editFieldPdfOpacity", "透明度")}
        <input
          type="number"
          data-testid="pdf-overlay-multi-opacity"
          min={0}
          max={1}
          step={0.05}
          value={opacity}
          placeholder="—"
          onChange={(event) => setOpacity(event.target.value)}
          onBlur={() => commitNumber(opacity, 0, 1, "opacity")}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          className={inputClass}
        />
      </label>
      {canSize && (
        <>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayWidth", "宽度")}
            <input
              type="number"
              data-testid="pdf-overlay-multi-width"
              min={8}
              max={2000}
              step={1}
              value={width}
              placeholder="—"
              onChange={(event) => setWidth(event.target.value)}
              onBlur={() => commitNumber(width, 8, 2000, "width")}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayHeight", "高度")}
            <input
              type="number"
              data-testid="pdf-overlay-multi-height"
              min={8}
              max={2000}
              step={1}
              value={height}
              placeholder="—"
              onChange={(event) => setHeight(event.target.value)}
              onBlur={() => commitNumber(height, 8, 2000, "height")}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className={inputClass}
            />
          </label>
        </>
      )}
      {canRotate && onRotate && (
        <>
          <button
            type="button"
            data-testid="pdf-overlay-multi-rotate-left"
            title={t("office.pdfOverlayRotateLeft", "逆时针旋转 15°")}
            aria-label={t("office.pdfOverlayRotateLeft", "逆时针旋转 15°")}
            onClick={() => onRotate(-15)}
            className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
          >
            ↺
          </button>
          <button
            type="button"
            data-testid="pdf-overlay-multi-rotate-right"
            title={t("office.pdfOverlayRotateRight", "顺时针旋转 15°")}
            aria-label={t("office.pdfOverlayRotateRight", "顺时针旋转 15°")}
            onClick={() => onRotate(15)}
            className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
          >
            ↻
          </button>
        </>
      )}
      {canRotate && (
        <label className="flex items-center gap-1">
          {t("office.editFieldPdfRotation", "旋转")}
          <input
            type="number"
            data-testid="pdf-overlay-multi-rotation"
            min={0}
            max={359}
            step={1}
            value={rotation}
            placeholder="—"
            onChange={(event) => setRotation(event.target.value)}
            onBlur={() => commitNumber(rotation, 0, 359, "rotation")}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className={inputClass}
          />
        </label>
      )}
      <button
        type="button"
        data-testid="pdf-overlay-multi-replace-color"
        onClick={() => onUpdate({ color: normalizedColor(color) })}
        className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
      >
        {t("office.pdfOverlayApplyColor", "应用颜色")}
      </button>
      {onAlign && (
        <>
          {(
            [
              ["left", "⇤", "pdfOverlayAlignLeft", "左对齐"],
              ["center-x", "↔", "pdfOverlayAlignCenterX", "水平居中"],
              ["right", "⇥", "pdfOverlayAlignRight", "右对齐"],
              ["top", "⤒", "pdfOverlayAlignTop", "顶对齐"],
              ["center-y", "↕", "pdfOverlayAlignCenterY", "垂直居中"],
              ["bottom", "⤓", "pdfOverlayAlignBottom", "底对齐"],
            ] as const
          ).map(([mode, glyph, key, fallback]) => (
            <button
              key={mode}
              type="button"
              data-testid={`pdf-overlay-multi-align-${mode}`}
              title={t(`office.${key}`, fallback)}
              aria-label={t(`office.${key}`, fallback)}
              onClick={() => onAlign(mode)}
              className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
            >
              {glyph}
            </button>
          ))}
        </>
      )}
      {onScale && (
        <>
          <button
            type="button"
            data-testid="pdf-overlay-multi-scale-down"
            title={t("office.pdfOverlayScaleDown", "缩小 10%")}
            aria-label={t("office.pdfOverlayScaleDown", "缩小 10%")}
            onClick={() => onScale(0.9)}
            className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
          >
            −10%
          </button>
          <button
            type="button"
            data-testid="pdf-overlay-multi-scale-up"
            title={t("office.pdfOverlayScaleUp", "放大 10%")}
            aria-label={t("office.pdfOverlayScaleUp", "放大 10%")}
            onClick={() => onScale(1.1)}
            className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
          >
            +10%
          </button>
        </>
      )}
      {onDuplicate && (
        <button
          type="button"
          data-testid="pdf-overlay-multi-duplicate"
          onClick={onDuplicate}
          className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
        >
          {t("office.pdfOverlayDuplicateSelected", "复制所选")}
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          data-testid="pdf-overlay-multi-delete"
          onClick={onDelete}
          className="rounded border border-red-300 px-1 py-0.5 text-red-600 hover:bg-red-50 dark:border-red-800 dark:hover:bg-red-900/30"
        >
          {t("office.pdfOverlayDeleteSelected", "删除所选")}
        </button>
      )}
    </div>
  );
}
