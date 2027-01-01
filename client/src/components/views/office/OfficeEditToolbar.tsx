/**
 * Office 预览工具栏「编辑工具栏」（2026-12-25）。
 * 按当前 .docx/.xlsx/.pptx 文件展示编辑动作按钮；点击后在弹层填写参数，
 * 直接调用 POST /v1/doc/edit（office:edit overwrite，先写历史备份）并刷新预览。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlignLeft,
  ArrowUpDown,
  BetweenHorizontalStart,
  BetweenVerticalStart,
  Columns3,
  Copy,
  Eraser,
  EyeOff,
  FileMinus2,
  FilePlus2,
  FileText,
  Filter,
  Grid3x3,
  Info,
  ListChecks,
  ListOrdered,
  Lock,
  Maximize2,
  Merge,
  MoveHorizontal,
  Palette,
  PanelTop,
  PencilRuler,
  Play,
  Plus,
  Replace,
  Rows3,
  Settings2,
  Shapes,
  Sheet,
  Sigma,
  Snowflake,
  Sparkles,
  SplitSquareHorizontal,
  SquareDashed,
  Table2,
  TextCursorInput,
  Trash2,
  Type,
  type LucideIcon,
} from "lucide-react";
import { officeApi } from "../../../services/officeApi";
import { officeEditSessionApi } from "../../../services/officeEditSession";
import type {
  OfficeEditSession,
  OfficePdfFormField,
} from "../../../types/office";
import {
  actionsForFile,
  type ActionDef,
  type FieldDef,
  type FormContext,
} from "./officeEditToolbarActions";
import { useOfficeStore } from "../../../stores/officeStore";

const ACTION_ICONS: Record<string, LucideIcon> = {
  replaceText: Replace,
  appendParagraph: Plus,
  deleteParagraph: Trash2,
  formatParagraph: AlignLeft,
  headerFooter: PanelTop,
  addTable: Table2,
  tableRows: Rows3,
  pageBreak: FilePlus2,
  mergeTableCells: Merge,
  tableCell: SquareDashed,
  tableFormat: Settings2,
  tableRowHeight: Rows3,
  pageSetup: PencilRuler,
  metadata: Info,
  fillTemplate: Sparkles,
  formatCells: Palette,
  clearRange: Eraser,
  dataValidation: ListChecks,
  setFormula: Sigma,
  mergeCells: Merge,
  unmergeCells: SplitSquareHorizontal,
  autoFilter: Filter,
  rowHeight: Rows3,
  insertRows: BetweenHorizontalStart,
  deleteRows: FileMinus2,
  insertColumns: BetweenVerticalStart,
  deleteColumns: Columns3,
  hideRowsCols: EyeOff,
  freezePanes: Snowflake,
  columnWidth: MoveHorizontal,
  sheetManage: Sheet,
  sheetTabColor: Palette,
  sheetVisibility: EyeOff,
  sheetProtection: Lock,
  sheetView: Grid3x3,
  sheetPageSetup: Settings2,
  formatShape: Type,
  slideNotes: FileText,
  shapeAdd: Shapes,
  shapeOrder: ArrowUpDown,
  addTextbox: TextCursorInput,
  deleteShape: Trash2,
  shapeDuplicate: Copy,
  slideBackground: Palette,
  slideSize: Maximize2,
  slideAdd: Plus,
  slideDuplicate: Copy,
  slideReorder: ListOrdered,
  slideDelete: Trash2,
  slideHidden: EyeOff,
  slideTransition: Play,
  pdfRotate: Replace,
  pdfDeletePages: Trash2,
  pdfReorder: ListChecks,
  pdfInsertBlank: FilePlus2,
  pdfDuplicate: FilePlus2,
  pdfExtract: ListChecks,
  pdfInsertPages: FilePlus2,
  pdfMergeInto: ListChecks,
  pdfCrop: SquareDashed,
  pdfWatermark: Sparkles,
  pdfPageNumbers: ListOrdered,
  pdfTextOverlay: TextCursorInput,
  pdfImageOverlay: Shapes,
  pdfFillForm: ListChecks,
  pdfStamp: Sparkles,
  pdfAnnotation: SquareDashed,
};

interface ToolbarGroupDef {
  key: string;
  labelKey: string;
  labelDefault: string;
  actionKeys: string[];
}

const GROUP_DEFS: Record<string, ToolbarGroupDef[]> = {
  docx: [
    {
      key: "text",
      labelKey: "office.editGroupText",
      labelDefault: "文本",
      actionKeys: [
        "replaceText",
        "formatParagraph",
        "appendParagraph",
        "deleteParagraph",
        "headerFooter",
        "metadata",
      ],
    },
    {
      key: "table",
      labelKey: "office.editGroupTable",
      labelDefault: "表格",
      actionKeys: [
        "addTable",
        "tableRows",
        "mergeTableCells",
        "tableCell",
        "tableFormat",
        "tableRowHeight",
      ],
    },
    {
      key: "page",
      labelKey: "office.editGroupPage",
      labelDefault: "页面",
      actionKeys: ["pageBreak", "pageSetup"],
    },
    {
      key: "template",
      labelKey: "office.editGroupTemplate",
      labelDefault: "模板",
      actionKeys: ["fillTemplate"],
    },
  ],
  xlsx: [
    {
      key: "cells",
      labelKey: "office.editGroupCells",
      labelDefault: "单元格",
      actionKeys: [
        "formatCells",
        "clearRange",
        "dataValidation",
        "setFormula",
        "mergeCells",
        "unmergeCells",
        "autoFilter",
        "replaceText",
      ],
    },
    {
      key: "rowsCols",
      labelKey: "office.editGroupRowsCols",
      labelDefault: "行列",
      actionKeys: [
        "insertRows",
        "deleteRows",
        "insertColumns",
        "deleteColumns",
        "rowHeight",
        "columnWidth",
        "hideRowsCols",
        "freezePanes",
      ],
    },
    {
      key: "sheet",
      labelKey: "office.editGroupSheet",
      labelDefault: "工作表",
      actionKeys: [
        "sheetManage",
        "sheetTabColor",
        "sheetVisibility",
        "sheetProtection",
        "sheetView",
        "sheetPageSetup",
      ],
    },
    {
      key: "template",
      labelKey: "office.editGroupTemplate",
      labelDefault: "模板",
      actionKeys: ["fillTemplate"],
    },
  ],
  pptx: [
    {
      key: "text",
      labelKey: "office.editGroupText",
      labelDefault: "文本",
      actionKeys: ["formatShape", "slideNotes", "replaceText"],
    },
    {
      key: "shape",
      labelKey: "office.editGroupShape",
      labelDefault: "形状",
      actionKeys: [
        "shapeAdd",
        "shapeOrder",
        "addTextbox",
        "deleteShape",
        "shapeDuplicate",
      ],
    },
    {
      key: "slides",
      labelKey: "office.editGroupSlides",
      labelDefault: "幻灯片",
      actionKeys: [
        "slideAdd",
        "slideDuplicate",
        "slideReorder",
        "slideDelete",
        "slideHidden",
        "slideTransition",
      ],
    },
    {
      key: "layout",
      labelKey: "office.editGroupLayout",
      labelDefault: "版式",
      actionKeys: ["slideBackground", "slideSize"],
    },
    {
      key: "template",
      labelKey: "office.editGroupTemplate",
      labelDefault: "模板",
      actionKeys: ["fillTemplate"],
    },
  ],
  pdf: [
    {
      key: "pages",
      labelKey: "office.editGroupPdfPages",
      labelDefault: "页面",
      actionKeys: [
        "pdfRotate",
        "pdfDeletePages",
        "pdfReorder",
        "pdfDuplicate",
        "pdfExtract",
        "pdfInsertPages",
        "pdfMergeInto",
        "pdfInsertBlank",
        "pdfCrop",
      ],
    },
    {
      key: "overlay",
      labelKey: "office.editGroupPdfOverlay",
      labelDefault: "叠加",
      actionKeys: [
        "pdfWatermark",
        "pdfPageNumbers",
        "pdfTextOverlay",
        "pdfImageOverlay",
        "pdfStamp",
        "pdfAnnotation",
        "pdfFillForm",
      ],
    },
  ],
};

function groupsForFile(
  fileName: string,
): Array<ToolbarGroupDef & { actions: ActionDef[] }> {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  const all = actionsForFile(fileName);
  const defs = GROUP_DEFS[ext] ?? [];
  return defs
    .map((def) => ({
      ...def,
      actions: def.actionKeys
        .map((key) => all.find((action) => action.key === key))
        .filter((action): action is ActionDef => Boolean(action)),
    }))
    .filter((group) => group.actions.length > 0);
}

function buildFormContext(fileName: string, anchor: unknown): FormContext {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  const ctx: FormContext = {
    paragraph: "1",
    sheet: "",
    range: "A1",
    cell: "A1",
    slide: "1",
  };
  if (!anchor || typeof anchor !== "object") return ctx;
  const record = anchor as Record<string, unknown>;
  if (ext === "docx" && record.kind === "docx") {
    const index = record.paragraphIndex;
    if (typeof index === "number" && index >= 0) {
      ctx.paragraph = String(index + 1);
    }
  }
  if (ext === "xlsx" && record.kind === "xlsx") {
    if (typeof record.sheetName === "string") ctx.sheet = record.sheetName;
    if (typeof record.range === "string" && record.range) {
      ctx.range = record.range;
    }
    if (typeof record.activeCell === "string" && record.activeCell) {
      ctx.cell = record.activeCell.toUpperCase();
    } else if (ctx.range && !ctx.range.includes(":")) {
      ctx.cell = ctx.range.toUpperCase();
    }
  }
  if (ext === "pptx" && record.kind === "pptx") {
    const index = record.slideIndex;
    if (typeof index === "number" && index >= 0) {
      ctx.slide = String(index + 1);
    }
  }
  return ctx;
}

function initialValues(
  fields: FieldDef[],
  ctx: FormContext,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (typeof field.defaultValue === "function") {
      values[field.name] = field.defaultValue(ctx);
    } else if (field.defaultValue !== undefined) {
      values[field.name] = field.defaultValue;
    } else if (field.type === "select") {
      values[field.name] = "";
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

export interface OfficeEditToolbarProps {
  fileName: string;
  filePath?: string;
  onError?: (message: string) => void;
  onEdited?: (filePath?: string) => Promise<void> | void;
}

export function OfficeEditToolbar({
  fileName,
  filePath,
  onError,
  onEdited,
}: OfficeEditToolbarProps) {
  const { t } = useTranslation();
  const previewAnchor = useOfficeStore((state) => state.previewAnchor);
  const fileList = useOfficeStore((state) => state.fileList);
  const pathSuggestions = useMemo(() => {
    const all = fileList
      .map((item) => item.path ?? item.name)
      .filter(Boolean);
    const lower = (value: string) => value.toLowerCase();
    return {
      pdf: all.filter((item) => lower(item).endsWith(".pdf")),
      image: all.filter((item) =>
        /\.(?:png|jpe?g)$/i.test(item.toLowerCase()),
      ),
    };
  }, [fileList]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [popoverLeft, setPopoverLeft] = useState(4);
  const [pdfFields, setPdfFields] = useState<OfficePdfFormField[] | null>(
    null,
  );
  const [pdfFieldsLoading, setPdfFieldsLoading] = useState(false);
  const [pdfFieldsError, setPdfFieldsError] = useState<string | null>(null);
  useEffect(() => {
    if (activeKey !== "pdfFillForm") {
      setPdfFields(null);
      setPdfFieldsError(null);
    }
  }, [activeKey]);
  const rootRef = useRef<HTMLDivElement>(null);

  const actions = useMemo(() => actionsForFile(fileName), [fileName]);
  const groups = useMemo(() => groupsForFile(fileName), [fileName]);
  const ctx = useMemo(
    () => buildFormContext(fileName, previewAnchor),
    [fileName, previewAnchor],
  );
  const activeAction = activeKey
    ? (actions.find((action) => action.key === activeKey) ?? null)
    : null;
  const ActiveIcon = activeAction
    ? (ACTION_ICONS[activeAction.key] ?? FileText)
    : FileText;

  useEffect(() => {
    setActiveKey(null);
    setValues({});
    setFormError(null);
    setNotice(null);
  }, [fileName]);

  useEffect(() => {
    if (!activeKey) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setActiveKey(null);
        setFormError(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveKey(null);
        setFormError(null);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [activeKey]);

  if (actions.length === 0) return null;

  const openAction = (action: ActionDef, trigger?: HTMLElement) => {
    if (submitting) return;
    const panelRect = rootRef.current?.getBoundingClientRect();
    const triggerRect = trigger?.getBoundingClientRect();
    if (panelRect && triggerRect) {
      const rawLeft = triggerRect.left - panelRect.left;
      const maxLeft = Math.max(4, panelRect.width - 288 - 4);
      setPopoverLeft(Math.max(4, Math.min(rawLeft, maxLeft)));
    } else {
      setPopoverLeft(4);
    }
    setActiveKey(action.key);
    setValues(initialValues(action.fields, ctx));
    setFormError(null);
    setNotice(null);
  };

  const parsePdfFieldsJson = (raw: string): Record<string, unknown> => {
    if (!raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // @ignore-catch — 非法 JSON 由提交校验提示
    }
    return {};
  };

  const buildPdfFieldsTemplate = (
    fields: OfficePdfFormField[],
  ): Record<string, unknown> => {
    const template: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.readOnly || field.type === "other") continue;
      template[field.name] =
        field.value ?? (field.type === "checkbox" ? false : "");
    }
    return template;
  };

  const addPdfFormField = (field: OfficePdfFormField) => {
    if (field.readOnly || field.type === "other") return;
    setValues((prev) => {
      const current = parsePdfFieldsJson(prev.fields ?? "");
      if (!(field.name in current)) {
        current[field.name] =
          field.type === "checkbox"
            ? Boolean(field.value)
            : field.type === "optionList" && Array.isArray(field.value)
              ? [...field.value]
              : typeof field.value === "string"
                ? field.value
                : "";
      }
      return { ...prev, fields: JSON.stringify(current, null, 2) };
    });
  };

  const updatePdfFormField = (name: string, value: unknown) => {
    setValues((prev) => {
      const current = parsePdfFieldsJson(prev.fields ?? "");
      current[name] = value;
      return { ...prev, fields: JSON.stringify(current, null, 2) };
    });
  };

  const fillPdfFieldsTemplate = () => {
    if (!pdfFields) return;
    setValues((prev) => ({
      ...prev,
      fields: JSON.stringify(buildPdfFieldsTemplate(pdfFields), null, 2),
    }));
  };

  const handleLoadPdfFormFields = async () => {
    if (pdfFieldsLoading) return;
    setPdfFieldsLoading(true);
    setPdfFieldsError(null);
    try {
      let session: OfficeEditSession | null | undefined =
        useOfficeStore.getState().editSessions[fileName];
      if (!session) {
        const selected = useOfficeStore.getState().selectedFile;
        const file =
          selected && selected.name === fileName
            ? selected
            : {
                id: fileName,
                name: fileName,
                ...(filePath ? { path: filePath } : {}),
              };
        session = await useOfficeStore.getState().ensureEditSession(file);
      }
      if (!session) {
        setPdfFieldsError(
          t(
            "office.pdfFormFieldsSessionFailed",
            "无法创建草稿会话以读取表单字段",
          ),
        );
        return;
      }
      const res = await officeEditSessionApi.formFields(session.id);
      if (!res.ok) {
        setPdfFieldsError(res.error);
        return;
      }
      setPdfFields(res.fields);
      setValues((prev) => ({
        ...prev,
        fields: JSON.stringify(buildPdfFieldsTemplate(res.fields), null, 2),
      }));
    } catch (err) {
      setPdfFieldsError(err instanceof Error ? err.message : String(err));
    } finally {
      setPdfFieldsLoading(false);
    }
  };

  const handleSubmit = async () => {
    if (!activeAction || submitting) return;
    const built = activeAction.build(values, ctx);
    if ("error" in built) {
      setFormError(built.error);
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const result = await officeApi.editDoc(filePath || fileName, built.input);
      if (!result.ok) {
        const message = result.error || t("office.editToolFailed", "编辑失败");
        setFormError(message);
        onError?.(message);
        if (
          result.code === "FILE_CHANGED" ||
          result.code === "REVISION_CONFLICT"
        ) {
          await useOfficeStore
            .getState()
            .refreshEditSession(fileName);
        }
        return;
      }
      const headline =
        result.output?.split("\n")[0]?.trim() ||
        t("office.editToolSuccess", "编辑已应用");
      if (result.session) {
        useOfficeStore.getState().setEditSession(result.session);
      }
      setActiveKey(null);
      setValues({});
      setNotice(headline);
      await onEdited?.(result.filePath);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : t("office.editToolFailed", "编辑失败");
      setFormError(message);
      onError?.(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={rootRef}
      data-testid="office-edit-toolbar"
      className="relative flex shrink-0 flex-col border-b border-gray-200 bg-gray-50/70 dark:border-gray-700 dark:bg-gray-900/50"
      onClick={(event) => event.stopPropagation()}
    >
      <div
        role="toolbar"
        aria-label={t("office.editToolbarTitle", "编辑工具栏")}
        className="flex min-w-0 max-w-full items-stretch gap-1 overflow-x-auto px-2 py-1"
      >
        {groups.map((group) => (
          <div
            key={group.key}
            role="group"
            aria-label={t(group.labelKey, group.labelDefault)}
            data-testid={`office-edit-group-${group.key}`}
            className="flex shrink-0 flex-col items-center gap-0.5 border-r border-gray-200 px-1 dark:border-gray-700"
          >
            <div className="flex items-center gap-0.5">
              {group.actions.map((action) => {
                const Icon = ACTION_ICONS[action.key] ?? FileText;
                const label = t(action.labelKey, action.labelDefault);
                return (
                  <button
                    key={action.key}
                    type="button"
                    data-testid={`office-edit-${action.key}`}
                    aria-haspopup="dialog"
                    aria-expanded={activeKey === action.key}
                    aria-label={label}
                    title={label}
                    disabled={submitting}
                    onClick={(event) => openAction(action, event.currentTarget)}
                    className={`flex h-7 w-7 items-center justify-center rounded hover:bg-gray-200 disabled:opacity-40 dark:hover:bg-gray-700 ${
                      activeKey === action.key
                        ? "bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-200"
                        : "text-gray-600 dark:text-gray-300"
                    }`}
                  >
                    <Icon
                      className="h-4 w-4"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
            <span className="text-[10px] leading-3 text-gray-400 dark:text-gray-500">
              {t(group.labelKey, group.labelDefault)}
            </span>
          </div>
        ))}
        {notice && (
          <span
            data-testid="office-edit-success"
            title={notice}
            className="ml-1 flex max-w-[16rem] shrink-0 items-center self-center truncate text-xs text-green-600 dark:text-green-400"
          >
            {notice}
          </span>
        )}
      </div>
      {activeAction && (
        <div
          role="dialog"
          aria-label={t(activeAction.labelKey, activeAction.labelDefault)}
          data-testid="office-edit-form"
          style={{ left: `${popoverLeft}px` }}
          className="absolute top-full z-50 mt-1 flex max-h-[420px] w-72 flex-col gap-1.5 overflow-y-auto rounded border border-gray-200 bg-white p-2 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          <div
            data-testid="office-edit-form-title"
            className="flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-200"
          >
            <ActiveIcon
              className="h-3.5 w-3.5 shrink-0"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <span>{t(activeAction.labelKey, activeAction.labelDefault)}</span>
          </div>
          <div className="text-[11px] leading-4 text-gray-500 dark:text-gray-400">
            {t(
              "office.editToolOverwriteHint",
              "提交后将直接修改当前文件（先写入历史备份，可用撤销恢复）",
            )}
          </div>
          {activeAction.fields.length === 0 && (
            <div className="text-xs text-gray-600 dark:text-gray-300">
              {t("office.editToolNoParams", "此操作无需填写参数，确认后执行。")}
            </div>
          )}
          {activeAction.fields.map((field) => (
            <label
              key={field.name}
              className="flex flex-col gap-0.5 text-[11px] text-gray-500 dark:text-gray-400"
            >
              {t(field.labelKey, field.labelDefault)}
              <FieldInput
                field={field}
                value={values[field.name] ?? ""}
                suggestions={
                  field.name === "image_path"
                    ? pathSuggestions.image
                    : field.name === "source_filepath" ||
                        field.name === "filepaths"
                      ? pathSuggestions.pdf
                      : []
                }
                onChange={(next) =>
                  setValues((prev) => ({ ...prev, [field.name]: next }))
                }
              />
            </label>
          ))}
          {activeAction.key === "pdfFillForm" && (
            <div className="flex flex-col gap-1 rounded border border-gray-200 p-1.5 text-[11px] dark:border-gray-700">
              <div className="flex items-center justify-between gap-2">
                <span className="text-gray-500 dark:text-gray-400">
                  {t("office.pdfFormFieldsTitle", "PDF 表单字段")}
                </span>
                <button
                  type="button"
                  data-testid="office-edit-pdf-fetch-fields"
                  disabled={pdfFieldsLoading}
                  onClick={() => void handleLoadPdfFormFields()}
                  className="rounded border border-gray-300 px-1.5 py-0.5 text-[10px] hover:bg-gray-100 disabled:opacity-40 dark:border-gray-600 dark:hover:bg-gray-700"
                >
                  {pdfFieldsLoading
                    ? t("office.pdfFormFieldsLoading", "读取中…")
                    : t("office.pdfFormFieldsFetch", "读取表单字段")}
                </button>
              </div>
              {pdfFieldsError && (
                <div
                  role="alert"
                  data-testid="office-edit-pdf-fields-error"
                  className="text-red-600 dark:text-red-400"
                >
                  {pdfFieldsError}
                </div>
              )}
              {pdfFields && pdfFields.length === 0 && (
                <div
                  data-testid="office-edit-pdf-fields-empty"
                  className="text-gray-500 dark:text-gray-400"
                >
                  {t("office.pdfFormFieldsEmpty", "未发现 AcroForm 字段")}
                </div>
              )}
              {pdfFields && pdfFields.length > 0 && (
                <div
                  data-testid="office-edit-pdf-fields"
                  className="flex flex-col gap-1"
                >
                  {pdfFields.map((field) => {
                    const current = parsePdfFieldsJson(
                      values.fields ?? "",
                    );
                    const currentValue = current[field.name];
                    const inputClass =
                      "min-w-0 flex-1 rounded border border-gray-300 px-1 py-0.5 text-[10px] text-gray-800 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100";
                    return (
                      <div
                        key={field.name}
                        className="flex items-center gap-1"
                      >
                        <button
                          type="button"
                          data-testid={`office-edit-pdf-field-${field.name}`}
                          disabled={
                            Boolean(field.readOnly) || field.type === "other"
                          }
                          onClick={() => addPdfFormField(field)}
                          className="max-w-[45%] shrink-0 truncate rounded px-1 py-0.5 text-left text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-blue-950/40"
                          title={`${field.name} (${field.type}${field.readOnly ? " · read-only" : ""}${field.required ? " · required" : ""})`}
                        >
                          {field.name}{" "}
                          <span className="text-gray-400">
                            ({field.type}
                            {field.readOnly ? " · read-only" : ""}
                            {field.required ? " · required" : ""})
                          </span>
                        </button>
                        {field.type === "checkbox" ? (
                          <input
                            type="checkbox"
                            data-testid={`office-edit-pdf-field-control-${field.name}`}
                            disabled={Boolean(field.readOnly)}
                            checked={Boolean(currentValue)}
                            onChange={(event) =>
                              updatePdfFormField(
                                field.name,
                                event.target.checked,
                              )
                            }
                            className="h-3 w-3"
                          />
                        ) : field.type === "optionList" &&
                          field.options &&
                          field.options.length > 0 ? (
                          <select
                            multiple
                            data-testid={`office-edit-pdf-field-control-${field.name}`}
                            disabled={Boolean(field.readOnly)}
                            value={
                              Array.isArray(currentValue)
                                ? currentValue
                                : typeof currentValue === "string" &&
                                    currentValue
                                  ? [currentValue]
                                  : []
                            }
                            onChange={(event) =>
                              updatePdfFormField(
                                field.name,
                                Array.from(event.target.selectedOptions).map(
                                  (option) => option.value,
                                ),
                              )
                            }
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
                            data-testid={`office-edit-pdf-field-control-${field.name}`}
                            disabled={Boolean(field.readOnly)}
                            value={
                              typeof currentValue === "string"
                                ? currentValue
                                : ""
                            }
                            onChange={(event) =>
                              updatePdfFormField(
                                field.name,
                                event.target.value,
                              )
                            }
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
                            data-testid={`office-edit-pdf-field-control-${field.name}`}
                            disabled={Boolean(field.readOnly)}
                            value={
                              typeof currentValue === "string"
                                ? currentValue
                                : currentValue === undefined ||
                                    currentValue === null
                                  ? ""
                                  : String(currentValue)
                            }
                            onChange={(event) =>
                              updatePdfFormField(
                                field.name,
                                event.target.value,
                              )
                            }
                            className={inputClass}
                          />
                        )}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="office-edit-pdf-fill-template"
                    onClick={fillPdfFieldsTemplate}
                    className="self-start rounded border border-gray-300 px-1.5 py-0.5 text-[10px] hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700"
                  >
                    {t("office.pdfFormFieldsFillTemplate", "填入字段模板")}
                  </button>
                </div>
              )}
            </div>
          )}
          {formError && (
            <div
              data-testid="office-edit-error"
              className="rounded bg-red-50 px-2 py-1 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300"
            >
              {formError}
            </div>
          )}
          <div className="flex gap-1.5">
            <button
              type="button"
              data-testid="office-edit-submit"
              disabled={submitting}
              onClick={() => void handleSubmit()}
              className="rounded bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {submitting
                ? t("office.editToolSubmitting", "执行中…")
                : t("office.editToolSubmit", "执行")}
            </button>
            <button
              type="button"
              data-testid="office-edit-cancel"
              disabled={submitting}
              onClick={() => {
                setActiveKey(null);
                setFormError(null);
              }}
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {t("office.cancel", "取消")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FieldInput({
  field,
  value,
  suggestions = [],
  onChange,
}: {
  field: FieldDef;
  value: string;
  suggestions?: string[];
  onChange: (value: string) => void;
}) {
  const baseClass =
    "w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100";
  const listId =
    suggestions.length > 0
      ? `office-edit-suggestions-${field.name}`
      : undefined;
  if (field.options) {
    return (
      <select
        data-testid={`office-edit-field-${field.name}`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={baseClass}
      >
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.labelDefault}
          </option>
        ))}
      </select>
    );
  }
  if (field.type === "textarea") {
    return (
      <textarea
        data-testid={`office-edit-field-${field.name}`}
        value={value}
        rows={3}
        placeholder={field.placeholder}
        onChange={(event) => onChange(event.target.value)}
        className={`${baseClass} resize-y font-mono`}
      />
    );
  }
  return (
    <>
      <input
        data-testid={`office-edit-field-${field.name}`}
        type={field.type === "number" ? "number" : "text"}
        value={value}
        placeholder={field.placeholder}
        {...(listId ? { list: listId } : {})}
        onChange={(event) => onChange(event.target.value)}
        className={baseClass}
      />
      {listId && (
        <datalist id={listId} data-testid={`${listId}-list`}>
          {suggestions.map((item) => (
            <option key={item} value={item} />
          ))}
        </datalist>
      )}
    </>
  );
}
