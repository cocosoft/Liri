import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeEditSessionApi } from "../../services/officeEditSession";
import type {
  OfficeEditSession,
  OfficePdfFormField,
} from "../../types/office";
import { applyInlineOfficeEdit } from "../views/office/officeInlineEdit";
import {
  initialPdfFormFieldValue,
  type PdfFormFieldValue,
} from "./PdfFormOverlayLayer";

/**
 * 加载当前 PDF 草稿的 AcroForm 字段与控件位置，并负责页内填写的
 * 本地状态同步与 fill_form 草稿写回（失败时恢复服务端字段值）。
 */
const FORM_FIELDS_CACHE_LIMIT = 20;

function valuesFromFields(
  fields: OfficePdfFormField[],
): Record<string, PdfFormFieldValue> {
  const next: Record<string, PdfFormFieldValue> = {};
  for (const field of fields) {
    next[field.name] = initialPdfFormFieldValue(field);
  }
  return next;
}

export function usePdfFormFields({
  selectedFile,
  activeSession,
  ready,
  onError,
}: {
  selectedFile:
    | { id: string; name: string; path?: string; mtime?: number }
    | null
    | undefined;
  activeSession: Pick<OfficeEditSession, "id" | "revision"> | null | undefined;
  ready: boolean;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation();
  const [fields, setFields] = useState<OfficePdfFormField[]>([]);
  const [values, setValues] = useState<Record<string, PdfFormFieldValue>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadTick, setLoadTick] = useState(0);
  const retry = useCallback(() => setLoadTick((value) => value + 1), []);
  const fieldsCacheRef = useRef<Map<string, OfficePdfFormField[]>>(new Map());
  const [failedFieldPage, setFailedFieldPage] = useState<number | null>(null);
  const [failedFieldName, setFailedFieldName] = useState<string | null>(null);
  const [highlightedField, setHighlightedField] = useState<string | null>(null);

  useEffect(() => {
    if (!highlightedField) return;
    const timer = window.setTimeout(() => setHighlightedField(null), 1600);
    return () => window.clearTimeout(timer);
  }, [highlightedField]);

  useEffect(() => {
    let cancelled = false;
    if (!ready || !selectedFile) {
      setFields([]);
      setLoadError(null);
      return;
    }
    const path = selectedFile.path ?? selectedFile.name;
    const cacheKey = `${path}:${selectedFile.mtime ?? ""}`;
    if (activeSession) {
      // 草稿会话期间字段可能被填写/回退，结束后需重新读取原始文件字段
      fieldsCacheRef.current.delete(cacheKey);
    } else {
      const cached = fieldsCacheRef.current.get(cacheKey);
      if (cached) {
        setLoadError(null);
        setFields(cached);
        setValues(valuesFromFields(cached));
        return;
      }
    }
    const request = activeSession
      ? officeEditSessionApi.formFields(activeSession.id)
      : officeEditSessionApi.formFieldsByPath(path);
    void request
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setLoadError(
            res.error ?? t("office.pdfFormFieldsLoadFailed", "读取表单字段失败"),
          );
          return;
        }
        setLoadError(null);
        if (!activeSession) {
          if (fieldsCacheRef.current.size >= FORM_FIELDS_CACHE_LIMIT) {
            const oldest = fieldsCacheRef.current.keys().next().value;
            if (oldest !== undefined) fieldsCacheRef.current.delete(oldest);
          }
          fieldsCacheRef.current.set(cacheKey, res.fields);
        }
        setFields(res.fields);
        setValues(valuesFromFields(res.fields));
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(
          err instanceof Error
            ? err.message
            : t("office.pdfFormFieldsLoadFailed", "读取表单字段失败"),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeSession?.id,
    activeSession?.revision,
    ready,
    selectedFile,
    loadTick,
    t,
  ]);

  const handleChange = useCallback(
    (name: string, value: PdfFormFieldValue) => {
      setValues((prev) => ({ ...prev, [name]: value }));
    },
    [],
  );

  const handleCommit = useCallback(
    async (name: string, value: PdfFormFieldValue) => {
      if (!selectedFile) return;
      const result = await applyInlineOfficeEdit(selectedFile, {
        action: "fill_form",
        fields: { [name]: value },
      });
      if (!result.ok) {
        const field = fields.find((item) => item.name === name);
        if (field) {
          setValues((prev) => ({
            ...prev,
            [name]: initialPdfFormFieldValue(field),
          }));
          const pageIndex = field.widgets?.[0]?.pageIndex;
          setFailedFieldPage(
            typeof pageIndex === "number" ? pageIndex + 1 : null,
          );
          setFailedFieldName(name);
        }
        onError(
          result.error ?? t("office.pdfFormFieldFailed", "填写表单字段失败"),
        );
        return;
      }
      setFailedFieldPage(null);
      setFailedFieldName(null);
      setHighlightedField(name);
      onError(null);
    },
    [fields, onError, selectedFile, t],
  );

  const clearFailedFieldPage = useCallback(() => {
    setFailedFieldPage(null);
    setFailedFieldName(null);
  }, []);

  const missingRequiredFields = fields
    .filter((field) => {
      if (!field.required || field.type === "other") return false;
      const value = values[field.name] ?? initialPdfFormFieldValue(field);
      if (Array.isArray(value)) return value.length === 0;
      if (typeof value === "boolean") return !value;
      return String(value).trim() === "";
    })
    .map((field) => field.name);

  return {
    fields,
    values,
    handleChange,
    handleCommit,
    failedFieldPage,
    failedFieldName,
    clearFailedFieldPage,
    highlightedField,
    missingRequiredFields,
    loadError,
    retry,
  };
}
