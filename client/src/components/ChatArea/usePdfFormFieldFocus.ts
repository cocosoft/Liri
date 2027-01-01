import { useEffect, type RefObject } from "react";

function scrollFieldIntoView(
  container: HTMLElement | null,
  fieldName: string,
): void {
  const field = container?.querySelector<HTMLElement>(
    `[data-testid="pdf-form-field-${fieldName}"]`,
  );
  if (typeof field?.scrollIntoView === "function") {
    field.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

/**
 * PDF 表单填写定位副作用：
 * - 失败时跳到字段所在页、高亮页面并滚动失败字段到可视区域；
 * - 成功时滚动高亮字段到可视区域。
 */
export function usePdfFormFieldFocus({
  failedPage,
  failedFieldName,
  highlightedField,
  containerRef,
  goToPage,
  onHighlightPage,
  onClearFailed,
}: {
  failedPage: number | null;
  failedFieldName: string | null;
  highlightedField: string | null;
  containerRef: RefObject<HTMLDivElement | null>;
  goToPage: (page: number) => void;
  onHighlightPage: (page: number) => void;
  onClearFailed: () => void;
}): void {
  useEffect(() => {
    if (failedPage === null) return;
    goToPage(failedPage);
    onHighlightPage(failedPage);
    onClearFailed();
    if (!failedFieldName) return;
    const name = failedFieldName;
    const timer = window.setTimeout(() => {
      scrollFieldIntoView(containerRef.current, name);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    failedPage,
    failedFieldName,
    goToPage,
    onHighlightPage,
    onClearFailed,
    containerRef,
  ]);

  useEffect(() => {
    if (!highlightedField) return;
    const name = highlightedField;
    const timer = window.setTimeout(() => {
      scrollFieldIntoView(containerRef.current, name);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [highlightedField, containerRef]);
}
