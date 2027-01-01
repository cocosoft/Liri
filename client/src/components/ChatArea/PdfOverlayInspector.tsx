import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OfficePdfOverlayInfo } from "../../types/office";

function normalizeColor(value: string | undefined): string {
  const raw = (value ?? "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : "#000000";
}

/** 选中的单个 PDF 叠加对象属性面板（颜色/透明度/字号/旋转角）。 */
export function PdfOverlayInspector({
  overlay,
  imageSuggestions = [],
  fontSuggestions = [],
  onUpdate,
  onDuplicate,
}: {
  overlay: OfficePdfOverlayInfo;
  imageSuggestions?: string[];
  fontSuggestions?: string[];
  onUpdate: (patch: Record<string, unknown>) => void;
  onDuplicate?: () => void;
}) {
  const { t } = useTranslation();
  const action = overlay.action.toLowerCase();
  const isImage = action === "image_overlay" || action === "image";
  const supportsColor = !isImage;
  const supportsFontSize =
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "annotation" ||
    action === "annotate";
  const supportsRotation =
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "image_overlay" ||
    action === "image";
  const supportsSize =
    action !== "text_overlay" && action !== "text";
  const supportsFont =
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "annotation" ||
    action === "annotate";
  const supportsBorder = action === "stamp";
  const supportsText =
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    ((action === "annotation" || action === "annotate") &&
      overlay.text !== undefined);
  const supportsDuplicate =
    action === "text_overlay" ||
    action === "text" ||
    action === "stamp" ||
    action === "image_overlay" ||
    action === "image" ||
    action === "annotation" ||
    action === "annotate";
  const supportsAnnotationType =
    action === "annotation" || action === "annotate";
  const isNoteAnnotation =
    supportsAnnotationType &&
    (overlay.annotationType ?? "highlight") === "note";
  const defaultWidth = isImage ? 160 : 120;
  const defaultHeight = isImage ? 120 : 40;
  const [color, setColor] = useState(normalizeColor(overlay.color));
  const [opacity, setOpacity] = useState(String(overlay.opacity ?? 1));
  const [fontSize, setFontSize] = useState(String(overlay.fontSize ?? ""));
  const [rotation, setRotation] = useState(String(overlay.rotation ?? 0));
  const [imagePath, setImagePath] = useState(overlay.imagePath ?? "");
  const [width, setWidth] = useState(
    String(overlay.width ?? defaultWidth),
  );
  const [height, setHeight] = useState(
    String(overlay.height ?? defaultHeight),
  );
  const [fontPath, setFontPath] = useState(overlay.fontPath ?? "");
  const [borderWidth, setBorderWidth] = useState(
    String(overlay.borderWidth ?? ""),
  );
  const [borderColor, setBorderColor] = useState(
    normalizeColor(overlay.borderColor ?? overlay.color ?? "#cc0000"),
  );
  const [fillEnabled, setFillEnabled] = useState(Boolean(overlay.fillColor));
  const [fillColor, setFillColor] = useState(
    normalizeColor(overlay.fillColor ?? "#ffffff"),
  );
  const [borderRadius, setBorderRadius] = useState(
    String(overlay.borderRadius ?? ""),
  );
  const [textShadowColor, setTextShadowColor] = useState(
    normalizeColor(overlay.textShadowColor ?? "#000000"),
  );
  const [textShadowOffset, setTextShadowOffset] = useState(
    String(overlay.textShadowOffset ?? ""),
  );
  const [textShadowAngle, setTextShadowAngle] = useState(
    String(overlay.textShadowAngle ?? 45),
  );
  const [textStrokeColor, setTextStrokeColor] = useState(
    normalizeColor(overlay.textStrokeColor ?? "#000000"),
  );
  const [textStrokeWidth, setTextStrokeWidth] = useState(
    String(overlay.textStrokeWidth ?? ""),
  );
  const [gradientStartColor, setGradientStartColor] = useState(
    normalizeColor(overlay.gradientStartColor ?? "#000000"),
  );
  const [gradientEndColor, setGradientEndColor] = useState(
    normalizeColor(overlay.gradientEndColor ?? "#3366ff"),
  );
  const [text, setText] = useState(overlay.text ?? "");

  useEffect(() => {
    setColor(normalizeColor(overlay.color));
    setOpacity(String(overlay.opacity ?? 1));
    setFontSize(String(overlay.fontSize ?? ""));
    setRotation(String(overlay.rotation ?? 0));
    setImagePath(overlay.imagePath ?? "");
    setWidth(String(overlay.width ?? defaultWidth));
    setHeight(String(overlay.height ?? defaultHeight));
    setFontPath(overlay.fontPath ?? "");
    setBorderWidth(String(overlay.borderWidth ?? ""));
    setBorderColor(
      normalizeColor(overlay.borderColor ?? overlay.color ?? "#cc0000"),
    );
    setFillEnabled(Boolean(overlay.fillColor));
    setFillColor(normalizeColor(overlay.fillColor ?? "#ffffff"));
    setBorderRadius(String(overlay.borderRadius ?? ""));
    setTextShadowColor(
      normalizeColor(overlay.textShadowColor ?? "#000000"),
    );
    setTextShadowOffset(String(overlay.textShadowOffset ?? ""));
    setTextShadowAngle(String(overlay.textShadowAngle ?? 45));
    setTextStrokeColor(
      normalizeColor(overlay.textStrokeColor ?? "#000000"),
    );
    setTextStrokeWidth(String(overlay.textStrokeWidth ?? ""));
    setGradientStartColor(
      normalizeColor(overlay.gradientStartColor ?? "#000000"),
    );
    setGradientEndColor(
      normalizeColor(overlay.gradientEndColor ?? "#3366ff"),
    );
    setText(overlay.text ?? "");
  }, [
    overlay.revision,
    overlay.color,
    overlay.opacity,
    overlay.fontSize,
    overlay.rotation,
    overlay.imagePath,
    overlay.width,
    overlay.height,
    overlay.fontPath,
    overlay.borderWidth,
    overlay.borderColor,
    overlay.fillColor,
    overlay.borderRadius,
    overlay.textShadowColor,
    overlay.textShadowOffset,
    overlay.textShadowAngle,
    overlay.textStrokeColor,
    overlay.textStrokeWidth,
    overlay.gradientStartColor,
    overlay.gradientEndColor,
    overlay.text,
    defaultWidth,
    defaultHeight,
  ]);

  const commitNumber = (
    raw: string,
    min: number,
    max: number,
    patchKey: string,
    current: number,
  ) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      if (patchKey === "opacity") setOpacity(String(current));
      else if (patchKey === "font_size") setFontSize(String(current));
      else if (patchKey === "rotation") setRotation(String(current));
      else if (patchKey === "width") setWidth(String(current));
      else if (patchKey === "height") setHeight(String(current));
      else if (patchKey === "border_width") {
        setBorderWidth(String(current));
      } else if (patchKey === "border_radius") {
        setBorderRadius(String(current));
      } else if (patchKey === "text_shadow_offset") {
        setTextShadowOffset(String(current));
      } else if (patchKey === "text_shadow_angle") {
        setTextShadowAngle(String(current));
      } else if (patchKey === "text_stroke_width") {
        setTextStrokeWidth(String(current));
      }
      return;
    }
    const next = Math.min(max, Math.max(min, parsed));
    if (Math.abs(next - current) < 1e-6) return;
    onUpdate({ [patchKey]: next });
  };

  const inputClass =
    "w-14 rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100";
  return (
    <div
      data-testid="pdf-overlay-inspector"
      className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-md border border-gray-200 bg-white/95 px-2 py-1 text-[10px] text-gray-700 shadow-md dark:border-neutral-700 dark:bg-neutral-900/95 dark:text-gray-200"
    >
      <span className="font-mono font-medium text-blue-700 dark:text-blue-300">
        #{overlay.revision} {overlay.action}
      </span>
      {supportsDuplicate && onDuplicate && (
        <button
          type="button"
          data-testid="pdf-overlay-inspector-duplicate"
          onClick={onDuplicate}
          className="rounded border border-gray-300 px-1 py-0.5 hover:bg-gray-100 dark:border-neutral-600 dark:hover:bg-neutral-800"
        >
          {t("office.pdfOverlayDuplicate", "复制")}
        </button>
      )}
      {supportsAnnotationType && (
        <label className="flex items-center gap-1">
          {t("office.pdfOverlayAnnotationType", "批注类型")}
          <select
            data-testid="pdf-overlay-inspector-annotation-type"
            value={overlay.annotationType ?? "highlight"}
            onChange={(event) =>
              onUpdate({ annotation_type: event.target.value })
            }
            className="rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          >
            <option value="highlight">
              {t("office.pdfOverlayAnnotationHighlight", "高亮")}
            </option>
            <option
              value="note"
              disabled={!overlay.text?.trim()}
              title={
                overlay.text?.trim()
                  ? undefined
                  : t(
                      "office.pdfOverlayAnnotationNoteHint",
                      "便签批注需要文本内容",
                    )
              }
            >
              {t("office.pdfOverlayAnnotationNote", "便签")}
            </option>
          </select>
        </label>
      )}
      {supportsText && (
        <label className="flex items-center gap-1">
          {t("office.pdfOverlayText", "内容")}
          {isNoteAnnotation ? (
            <textarea
              data-testid="pdf-overlay-inspector-text"
              rows={2}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onBlur={() => {
                const next = text.trim();
                if (next && next !== (overlay.text ?? "").trim()) {
                  onUpdate({ text: next });
                }
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.ctrlKey || event.metaKey)
                ) {
                  event.currentTarget.blur();
                }
              }}
              className="w-40 resize-y rounded border border-gray-300 bg-white px-1 py-0.5 font-sans text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
            />
          ) : (
            <input
              type="text"
              data-testid="pdf-overlay-inspector-text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onBlur={() => {
                const next = text.trim();
                if (next && next !== (overlay.text ?? "").trim()) {
                  onUpdate({ text: next });
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className="w-40 rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
            />
          )}
        </label>
      )}
      {isImage && (
        <label className="flex items-center gap-1">
          {t("office.pdfOverlayImagePath", "图片路径")}
          <input
            type="text"
            data-testid="pdf-overlay-inspector-image-path"
            list="pdf-overlay-inspector-image-paths"
            value={imagePath}
            placeholder={t(
              "office.pdfInlineImagePlaceholder",
              "选择或输入图片路径（PNG/JPEG）",
            )}
            onChange={(event) => setImagePath(event.target.value)}
            onBlur={() => {
              const next = imagePath.trim();
              if (next && next !== (overlay.imagePath ?? "").trim()) {
                onUpdate({ image_path: next });
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className="w-40 rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          />
          <datalist id="pdf-overlay-inspector-image-paths">
            {imageSuggestions.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </label>
      )}
      {supportsColor && (
        <label className="flex items-center gap-1">
          {t("office.editFieldColor", "颜色")}
          <input
            type="color"
            data-testid="pdf-overlay-inspector-color"
            value={color}
            onChange={(event) => setColor(event.target.value)}
            onBlur={() => {
              const next = normalizeColor(color);
              if (next !== normalizeColor(overlay.color)) onUpdate({ color: next });
            }}
            className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
          />
        </label>
      )}
      <label className="flex items-center gap-1">
        {t("office.editFieldPdfOpacity", "透明度")}
        <input
          type="number"
          data-testid="pdf-overlay-inspector-opacity"
          min={0}
          max={1}
          step={0.05}
          value={opacity}
          onChange={(event) => setOpacity(event.target.value)}
          onBlur={() =>
            commitNumber(
              opacity,
              0,
              1,
              "opacity",
              overlay.opacity ?? 1,
            )
          }
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          className={inputClass}
        />
      </label>
      {supportsSize && (
        <>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayWidth", "宽度")}
            <input
              type="number"
              data-testid="pdf-overlay-inspector-width"
              min={8}
              max={2000}
              step={1}
              value={width}
              onChange={(event) => setWidth(event.target.value)}
              onBlur={() =>
                commitNumber(
                  width,
                  8,
                  2000,
                  "width",
                  overlay.width ?? defaultWidth,
                )
              }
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
              data-testid="pdf-overlay-inspector-height"
              min={8}
              max={2000}
              step={1}
              value={height}
              onChange={(event) => setHeight(event.target.value)}
              onBlur={() =>
                commitNumber(
                  height,
                  8,
                  2000,
                  "height",
                  overlay.height ?? defaultHeight,
                )
              }
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className={inputClass}
            />
          </label>
        </>
      )}
      {supportsBorder && (
        <label className="flex items-center gap-1">
          {t("office.pdfOverlayTextAlign", "对齐")}
          <select
            data-testid="pdf-overlay-inspector-text-align"
            value={overlay.textAlign ?? "center"}
            onChange={(event) => onUpdate({ text_align: event.target.value })}
            className="rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          >
            <option value="left">
              {t("office.pdfOverlayTextAlignLeft", "左对齐")}
            </option>
            <option value="center">
              {t("office.pdfOverlayTextAlignCenter", "居中")}
            </option>
            <option value="right">
              {t("office.pdfOverlayTextAlignRight", "右对齐")}
            </option>
          </select>
        </label>
      )}
      {supportsBorder && (
        <>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayBorderWidth", "边框宽度")}
            <input
              type="number"
              data-testid="pdf-overlay-inspector-border-width"
              min={0}
              max={50}
              step={1}
              value={borderWidth}
              placeholder="auto"
              onChange={(event) => setBorderWidth(event.target.value)}
              onBlur={() => {
                if (!borderWidth.trim()) return;
                commitNumber(
                  borderWidth,
                  0,
                  50,
                  "border_width",
                  overlay.borderWidth ?? Math.max(1, (overlay.fontSize ?? 18) * 0.08),
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayBorderRadius", "圆角")}
            <input
              type="number"
              data-testid="pdf-overlay-inspector-border-radius"
              min={0}
              max={100}
              step={1}
              value={borderRadius}
              placeholder="0"
              onChange={(event) => setBorderRadius(event.target.value)}
              onBlur={() => {
                if (!borderRadius.trim()) return;
                commitNumber(
                  borderRadius,
                  0,
                  100,
                  "border_radius",
                  overlay.borderRadius ?? 0,
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayBorderStyle", "边框样式")}
            <select
              data-testid="pdf-overlay-inspector-border-style"
              value={overlay.borderStyle ?? "solid"}
              onChange={(event) =>
                onUpdate({ border_style: event.target.value })
              }
              className="rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
            >
              <option value="solid">
                {t("office.pdfOverlayBorderSolid", "实线")}
              </option>
              <option value="dashed">
                {t("office.pdfOverlayBorderDashed", "虚线")}
              </option>
              <option value="dotted">
                {t("office.pdfOverlayBorderDotted", "点线")}
              </option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            {t("office.pdfOverlayBorderColor", "边框颜色")}
            <input
              type="color"
              data-testid="pdf-overlay-inspector-border-color"
              value={borderColor}
              onChange={(event) => setBorderColor(event.target.value)}
              onBlur={() => {
                const next = normalizeColor(borderColor);
                const current = normalizeColor(
                  overlay.borderColor ?? overlay.color ?? "#cc0000",
                );
                if (next !== current) onUpdate({ border_color: next });
              }}
              className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
            />
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              data-testid="pdf-overlay-inspector-fill-enabled"
              checked={fillEnabled}
              onChange={(event) => {
                const checked = event.target.checked;
                setFillEnabled(checked);
                onUpdate({
                  fill_color: checked ? normalizeColor(fillColor) : "",
                });
              }}
              className="h-3 w-3"
            />
            {t("office.pdfOverlayFillColor", "填充色")}
            <input
              type="color"
              data-testid="pdf-overlay-inspector-fill-color"
              value={fillColor}
              disabled={!fillEnabled}
              onChange={(event) => setFillColor(event.target.value)}
              onBlur={() => {
                if (!fillEnabled) return;
                const next = normalizeColor(fillColor);
                if (next !== normalizeColor(overlay.fillColor ?? "#ffffff")) {
                  onUpdate({ fill_color: next });
                }
              }}
              className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0 disabled:opacity-40"
            />
          </label>
        </>
      )}
      {supportsFont && (
        <label className="flex items-center gap-1">
          {t("office.pdfOverlayFontPath", "字体文件")}
          <input
            type="text"
            data-testid="pdf-overlay-inspector-font-path"
            list="pdf-overlay-inspector-font-paths"
            value={fontPath}
            placeholder={t(
              "office.pdfOverlayFontPathPlaceholder",
              "可选，默认内置字体",
            )}
            onChange={(event) => setFontPath(event.target.value)}
            onBlur={() => {
              const next = fontPath.trim();
              if (next !== (overlay.fontPath ?? "").trim()) {
                onUpdate({ font_path: next });
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className="w-36 rounded border border-gray-300 bg-white px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          />
          <datalist id="pdf-overlay-inspector-font-paths">
            {fontSuggestions.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </label>
      )}
      {supportsFont && (
        <>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              data-testid="pdf-overlay-inspector-bold"
              checked={Boolean(overlay.bold)}
              onChange={(event) => onUpdate({ bold: event.target.checked })}
              className="h-3 w-3"
            />
            {t("office.pdfOverlayBold", "加粗")}
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              data-testid="pdf-overlay-inspector-text-shadow"
              checked={Boolean(overlay.textShadow)}
              onChange={(event) =>
                onUpdate({ text_shadow: event.target.checked })
              }
              className="h-3 w-3"
            />
            {t("office.pdfOverlayTextShadow", "文字阴影")}
          </label>
          {overlay.textShadow && (
            <>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayTextShadowColor", "阴影颜色")}
                <input
                  type="color"
                  data-testid="pdf-overlay-inspector-text-shadow-color"
                  value={textShadowColor}
                  onChange={(event) =>
                    setTextShadowColor(event.target.value)
                  }
                  onBlur={() => {
                    const next = normalizeColor(textShadowColor);
                    if (
                      next !==
                      normalizeColor(overlay.textShadowColor ?? "#000000")
                    ) {
                      onUpdate({ text_shadow_color: next });
                    }
                  }}
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
              </label>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayTextShadowOffset", "阴影偏移")}
                <input
                  type="number"
                  data-testid="pdf-overlay-inspector-text-shadow-offset"
                  min={0}
                  max={100}
                  step={1}
                  value={textShadowOffset}
                  placeholder="auto"
                  onChange={(event) =>
                    setTextShadowOffset(event.target.value)
                  }
                  onBlur={() => {
                    if (!textShadowOffset.trim()) return;
                    commitNumber(
                      textShadowOffset,
                      0,
                      100,
                      "text_shadow_offset",
                      overlay.textShadowOffset ?? 0,
                    );
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  className={inputClass}
                />
              </label>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayTextShadowAngle", "阴影角度")}
                <input
                  type="number"
                  data-testid="pdf-overlay-inspector-text-shadow-angle"
                  min={0}
                  max={360}
                  step={5}
                  value={textShadowAngle}
                  onChange={(event) =>
                    setTextShadowAngle(event.target.value)
                  }
                  onBlur={() => {
                    if (!textShadowAngle.trim()) return;
                    commitNumber(
                      textShadowAngle,
                      0,
                      360,
                      "text_shadow_angle",
                      overlay.textShadowAngle ?? 45,
                    );
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  className={inputClass}
                />
              </label>
            </>
          )}
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              data-testid="pdf-overlay-inspector-text-stroke"
              checked={Boolean(overlay.textStroke)}
              onChange={(event) =>
                onUpdate({ text_stroke: event.target.checked })
              }
              className="h-3 w-3"
            />
            {t("office.pdfOverlayTextStroke", "文字描边")}
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              data-testid="pdf-overlay-inspector-gradient-enabled"
              checked={Boolean(
                overlay.gradientStartColor || overlay.gradientEndColor,
              )}
              onChange={(event) => {
                const checked = event.target.checked;
                const start = normalizeColor(gradientStartColor);
                const end = normalizeColor(gradientEndColor);
                onUpdate(
                  checked
                    ? {
                        gradient_start_color: start,
                        gradient_end_color: end,
                      }
                    : {
                        gradient_start_color: "",
                        gradient_end_color: "",
                      },
                );
              }}
              className="h-3 w-3"
            />
            {t("office.pdfOverlayGradient", "文字渐变")}
          </label>
          {(overlay.gradientStartColor || overlay.gradientEndColor) && (
            <>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayGradientStart", "渐变起色")}
                <input
                  type="color"
                  data-testid="pdf-overlay-inspector-gradient-start"
                  value={gradientStartColor}
                  onChange={(event) =>
                    setGradientStartColor(event.target.value)
                  }
                  onBlur={() =>
                    onUpdate({
                      gradient_start_color: normalizeColor(gradientStartColor),
                      gradient_end_color: normalizeColor(gradientEndColor),
                    })
                  }
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
              </label>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayGradientEnd", "渐变止色")}
                <input
                  type="color"
                  data-testid="pdf-overlay-inspector-gradient-end"
                  value={gradientEndColor}
                  onChange={(event) =>
                    setGradientEndColor(event.target.value)
                  }
                  onBlur={() =>
                    onUpdate({
                      gradient_start_color: normalizeColor(gradientStartColor),
                      gradient_end_color: normalizeColor(gradientEndColor),
                    })
                  }
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
              </label>
            </>
          )}
          {overlay.textStroke && (
            <>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayTextStrokeColor", "描边颜色")}
                <input
                  type="color"
                  data-testid="pdf-overlay-inspector-text-stroke-color"
                  value={textStrokeColor}
                  onChange={(event) =>
                    setTextStrokeColor(event.target.value)
                  }
                  onBlur={() => {
                    const next = normalizeColor(textStrokeColor);
                    if (
                      next !==
                      normalizeColor(overlay.textStrokeColor ?? "#000000")
                    ) {
                      onUpdate({ text_stroke_color: next });
                    }
                  }}
                  className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                />
              </label>
              <label className="flex items-center gap-1">
                {t("office.pdfOverlayTextStrokeWidth", "描边宽度")}
                <input
                  type="number"
                  data-testid="pdf-overlay-inspector-text-stroke-width"
                  min={0.1}
                  max={10}
                  step={0.1}
                  value={textStrokeWidth}
                  placeholder="auto"
                  onChange={(event) =>
                    setTextStrokeWidth(event.target.value)
                  }
                  onBlur={() => {
                    const parsed = Number(textStrokeWidth);
                    if (!textStrokeWidth.trim() || !Number.isFinite(parsed)) {
                      return;
                    }
                    const next = Math.min(10, Math.max(0.1, parsed));
                    if (
                      Math.abs(next - (overlay.textStrokeWidth ?? 0)) > 1e-6
                    ) {
                      onUpdate({ text_stroke_width: next });
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  className={inputClass}
                />
              </label>
            </>
          )}
        </>
      )}
      {supportsFontSize && (
        <label className="flex items-center gap-1">
          {t("office.editFieldFontSize", "字号")}
          <input
            type="number"
            data-testid="pdf-overlay-inspector-font-size"
            min={4}
            max={200}
            step={1}
            value={fontSize}
            onChange={(event) => setFontSize(event.target.value)}
            onBlur={() =>
              commitNumber(
                fontSize,
                4,
                200,
                "font_size",
                overlay.fontSize ?? 14,
              )
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className={inputClass}
          />
        </label>
      )}
      {supportsRotation && (
        <label className="flex items-center gap-1">
          {t("office.editFieldPdfRotation", "旋转")}
          <input
            type="number"
            data-testid="pdf-overlay-inspector-rotation"
            min={0}
            max={359}
            step={1}
            value={rotation}
            onChange={(event) => setRotation(event.target.value)}
            onBlur={() =>
              commitNumber(
                rotation,
                0,
                359,
                "rotation",
                overlay.rotation ?? 0,
              )
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className={inputClass}
          />
        </label>
      )}
    </div>
  );
}
