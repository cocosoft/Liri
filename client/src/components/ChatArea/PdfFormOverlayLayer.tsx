import { useTranslation } from "react-i18next";
import type { OfficePdfFormField } from "../../types/office";

export type PdfFormFieldValue = string | boolean | string[];

export interface PdfPageViewport {
  width: number;
  height: number;
  /** pdf.js viewport 变换矩阵 [a,b,c,d,e,f]（PDF 坐标 → 视口坐标） */
  transform: number[];
}

export function mapPdfRectToPercent(
  rect: { x: number; y: number; width: number; height: number },
  viewport: PdfPageViewport,
): { left: number; top: number; width: number; height: number } {
  if (viewport.width <= 0 || viewport.height <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const t =
    viewport.transform.length >= 6
      ? viewport.transform
      : [1, 0, 0, -1, 0, viewport.height];
  const toViewportX = (x: number, y: number) => t[0]! * x + t[2]! * y + t[4]!;
  const toViewportY = (x: number, y: number) => t[1]! * x + t[3]! * y + t[5]!;
  const corners: Array<[number, number]> = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ];
  const xs = corners.map(([x, y]) => toViewportX(x, y));
  const ys = corners.map(([x, y]) => toViewportY(x, y));
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    left: (minX / viewport.width) * 100,
    top: (minY / viewport.height) * 100,
    width: ((maxX - minX) / viewport.width) * 100,
    height: ((maxY - minY) / viewport.height) * 100,
  };
}

export function initialPdfFormFieldValue(
  field: OfficePdfFormField,
): PdfFormFieldValue {
  if (field.type === "checkbox") return Boolean(field.value);
  if (Array.isArray(field.value)) {
    if (field.type === "optionList") return [...field.value];
    return field.value[0] ?? "";
  }
  if (field.value === undefined || field.value === null) return "";
  return String(field.value);
}

function controlValue(
  field: OfficePdfFormField,
  values: Record<string, PdfFormFieldValue>,
): PdfFormFieldValue {
  const value = values[field.name];
  if (value !== undefined) return value;
  return initialPdfFormFieldValue(field);
}

function sameValue(a: PdfFormFieldValue, b: PdfFormFieldValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 在 PDF 页面控件矩形上叠加 AcroForm 输入控件（文本/复选/下拉/单选）。 */
function formControlsInPreview(current: HTMLElement): HTMLElement[] {
  const root = current.closest("[data-pdf-preview-root]") ?? document;
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      '[data-testid^="pdf-form-field-control-"]',
    ),
  ).filter((element) => !element.hasAttribute("disabled"));
}

function focusAdjacentFormControl(
  current: HTMLElement,
  direction: 1 | -1,
): boolean {
  const controls = formControlsInPreview(current);
  const index = controls.indexOf(current);
  const next = index >= 0 ? controls[index + direction] : undefined;
  if (!next) return false;
  next.focus();
  return true;
}

function wrapFormControlFocus(
  event: React.KeyboardEvent<HTMLDivElement>,
): void {
  if (event.key !== "Tab") return;
  const control = event.target as HTMLElement | null;
  if (!control) return;
  const controls = formControlsInPreview(control);
  const index = controls.indexOf(control);
  if (index < 0) return;
  const nextIndex = event.shiftKey ? index - 1 : index + 1;
  if (nextIndex >= 0 && nextIndex < controls.length) return;
  event.preventDefault();
  const wrapped = controls[nextIndex < 0 ? controls.length - 1 : 0];
  wrapped?.focus();
}

export function PdfFormOverlayLayer({
  pageNumber,
  pageViewport,
  fields,
  values,
  highlightedField = null,
  onChange,
  onCommit,
}: {
  pageNumber: number;
  pageViewport: PdfPageViewport | null;
  fields: OfficePdfFormField[];
  values: Record<string, PdfFormFieldValue>;
  highlightedField?: string | null;
  onChange: (name: string, value: PdfFormFieldValue) => void;
  onCommit: (name: string, value: PdfFormFieldValue) => void;
}) {
  const { t } = useTranslation();
  if (!pageViewport || pageViewport.width <= 0 || pageViewport.height <= 0) {
    return null;
  }
  const entries = fields
    .flatMap((field) =>
      field.type === "other"
        ? []
        : (field.widgets ?? [])
            .filter((widget) => widget.pageIndex === pageNumber - 1)
            .map((widget) => ({ field, widget })),
    )
    .sort((a, b) => {
      if (a.widget.y !== b.widget.y) return b.widget.y - a.widget.y;
      return a.widget.x - b.widget.x;
    });
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(({ field, widget }) => {
        const value = controlValue(field, values);
        const initial = initialPdfFormFieldValue(field);
        const mapped = mapPdfRectToPercent(widget, pageViewport);
        const style: React.CSSProperties = {
          left: `${mapped.left}%`,
          top: `${mapped.top}%`,
          width: `${mapped.width}%`,
          height: `${mapped.height}%`,
        };
        const stop = (event: React.SyntheticEvent) => event.stopPropagation();
        const commit = (next: PdfFormFieldValue) => {
          if (!sameValue(next, initial)) onCommit(field.name, next);
        };
        const disabled = Boolean(field.readOnly);
        const missingRequired =
          Boolean(field.required) &&
          (Array.isArray(value)
            ? value.length === 0
            : typeof value === "string"
              ? value.trim() === ""
              : !value);
        const inputClass = `h-full w-full rounded-sm border bg-white/90 px-1 text-[11px] text-gray-800 outline-none focus:border-blue-600 disabled:opacity-60 dark:bg-neutral-900/90 dark:text-gray-100 ${
          missingRequired
            ? "border-red-500 ring-1 ring-red-400"
            : "border-blue-400"
        }`;
        return (
          <div
            key={`${field.name}:${widget.pageIndex}:${widget.x}:${widget.y}`}
            data-testid={`pdf-form-field-${field.name}`}
            data-highlighted={highlightedField === field.name ? true : undefined}
            className={`absolute z-10 box-border max-w-full rounded-sm ${
              highlightedField === field.name
                ? "ring-2 ring-blue-500 ring-offset-1"
                : missingRequired
                  ? "ring-1 ring-red-400"
                  : ""
            }`}
            style={style}
            onMouseDown={stop}
            onClick={stop}
            onDoubleClick={stop}
            onPointerDown={stop}
            onKeyDown={wrapFormControlFocus}
            title={`${field.name} (${field.type}${field.readOnly ? " · read-only" : ""}${field.required ? " · required" : ""})`}
          >
            {field.type === "checkbox" ? (
              <input
                type="checkbox"
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
                aria-required={Boolean(field.required)}
                aria-invalid={missingRequired ? true : undefined}
                disabled={disabled}
                checked={Boolean(value)}
                onChange={(event) => {
                  onChange(field.name, event.target.checked);
                  onCommit(field.name, event.target.checked);
                }}
                className="h-full w-full accent-blue-600"
              />
            ) : field.type === "radio" && widget.option ? (
              <input
                type="radio"
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={`${field.name} ${widget.option}`}
                aria-required={Boolean(field.required)}
                aria-invalid={missingRequired ? true : undefined}
                name={`pdf-radio-${field.name}`}
                disabled={disabled}
                checked={typeof value === "string" && value === widget.option}
                onChange={() => {
                  onChange(field.name, widget.option!);
                  onCommit(field.name, widget.option!);
                }}
                className="h-full w-full accent-blue-600"
              />
            ) : field.type === "optionList" &&
              field.options &&
              field.options.length > 0 ? (
              <select
                multiple
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
                aria-required={Boolean(field.required)}
                aria-invalid={missingRequired ? true : undefined}
                disabled={disabled}
                value={Array.isArray(value) ? value : value ? [String(value)] : []}
                onChange={(event) => {
                  const selected = Array.from(event.target.selectedOptions).map(
                    (option) => option.value,
                  );
                  onChange(field.name, selected);
                  commit(selected);
                }}
                className={inputClass}
              >
                {field.options.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            ) : field.options && field.options.length > 0 ? (
              <select
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
                aria-required={Boolean(field.required)}
                aria-invalid={missingRequired ? true : undefined}
                disabled={disabled}
                value={typeof value === "string" ? value : ""}
                onChange={(event) => {
                  onChange(field.name, event.target.value);
                  commit(event.target.value);
                }}
                className={inputClass}
              >
                <option value="" />
                {field.options.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
                aria-required={Boolean(field.required)}
                aria-invalid={missingRequired ? true : undefined}
                disabled={disabled}
                value={typeof value === "string" ? value : ""}
                placeholder={t(
                  "office.pdfFormFieldPlaceholderNamed",
                  "填写 {{name}}",
                  { name: field.name },
                )}
                onChange={(event) => onChange(field.name, event.target.value)}
                onBlur={(event) => commit(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (
                      !focusAdjacentFormControl(
                        event.currentTarget,
                        event.shiftKey ? -1 : 1,
                      )
                    ) {
                      event.currentTarget.blur();
                    }
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    onChange(field.name, initial);
                  }
                }}
                className={inputClass}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
