import { useTranslation } from "react-i18next";
import type { OfficePdfFormField } from "../../types/office";

export type PdfFormFieldValue = string | boolean;

export function initialPdfFormFieldValue(
  field: OfficePdfFormField,
): PdfFormFieldValue {
  if (field.type === "checkbox") return Boolean(field.value);
  if (Array.isArray(field.value)) return field.value[0] ?? "";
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
  return String(a) === String(b);
}

/** 在 PDF 页面控件矩形上叠加 AcroForm 输入控件（文本/复选/下拉/单选）。 */
export function PdfFormOverlayLayer({
  pageNumber,
  pageSize,
  fields,
  values,
  onChange,
  onCommit,
}: {
  pageNumber: number;
  pageSize: { width: number; height: number } | null;
  fields: OfficePdfFormField[];
  values: Record<string, PdfFormFieldValue>;
  onChange: (name: string, value: PdfFormFieldValue) => void;
  onCommit: (name: string, value: PdfFormFieldValue) => void;
}) {
  const { t } = useTranslation();
  if (!pageSize || pageSize.width <= 0 || pageSize.height <= 0) return null;
  const entries = fields.flatMap((field) =>
    (field.widgets ?? [])
      .filter((widget) => widget.pageIndex === pageNumber - 1)
      .map((widget) => ({ field, widget })),
  );
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(({ field, widget }) => {
        const value = controlValue(field, values);
        const initial = initialPdfFormFieldValue(field);
        const style: React.CSSProperties = {
          left: `${(widget.x / pageSize.width) * 100}%`,
          top: `${(1 - (widget.y + widget.height) / pageSize.height) * 100}%`,
          width: `${(widget.width / pageSize.width) * 100}%`,
          height: `${(widget.height / pageSize.height) * 100}%`,
        };
        const stop = (event: React.SyntheticEvent) => event.stopPropagation();
        const commit = (next: PdfFormFieldValue) => {
          if (!sameValue(next, initial)) onCommit(field.name, next);
        };
        const inputClass =
          "h-full w-full rounded-sm border border-blue-400 bg-white/90 px-1 text-[11px] text-gray-800 outline-none focus:border-blue-600 dark:bg-neutral-900/90 dark:text-gray-100";
        return (
          <div
            key={`${field.name}:${widget.pageIndex}:${widget.x}:${widget.y}`}
            data-testid={`pdf-form-field-${field.name}`}
            className="absolute z-10 box-border max-w-full"
            style={style}
            onMouseDown={stop}
            onClick={stop}
            onDoubleClick={stop}
            onPointerDown={stop}
            title={`${field.name} (${field.type})`}
          >
            {field.type === "checkbox" ? (
              <input
                type="checkbox"
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
                checked={Boolean(value)}
                onChange={(event) => {
                  onChange(field.name, event.target.checked);
                  onCommit(field.name, event.target.checked);
                }}
                className="h-full w-full accent-blue-600"
              />
            ) : field.options && field.options.length > 0 ? (
              <select
                data-testid={`pdf-form-field-control-${field.name}`}
                aria-label={field.name}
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
                value={typeof value === "string" ? value : ""}
                placeholder={t("office.pdfFormFieldPlaceholder", "填写字段")}
                onChange={(event) => onChange(field.name, event.target.value)}
                onBlur={(event) => commit(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commit(event.currentTarget.value);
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
