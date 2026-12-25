/**
 * Office 预览工具栏「编辑工具栏」（2026-12-25）。
 * 按当前 .docx/.xlsx/.pptx 文件展示编辑动作按钮；点击后在弹层填写参数，
 * 直接调用 POST /v1/doc/edit（office:edit overwrite，先写历史备份）并刷新预览。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlignLeft,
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
  Info,
  ListOrdered,
  Maximize2,
  Merge,
  MoveHorizontal,
  Palette,
  PanelTop,
  PencilRuler,
  Plus,
  Replace,
  Rows3,
  Sheet,
  Sigma,
  Snowflake,
  Sparkles,
  SplitSquareHorizontal,
  Table2,
  TextCursorInput,
  Trash2,
  Type,
  type LucideIcon,
} from "lucide-react";
import { officeApi } from "../../../services/officeApi";
import { useOfficeStore } from "../../../stores/officeStore";

type FieldType =
  "text" | "textarea" | "number" | "boolean" | "select" | "json" | "list";

interface FieldDef {
  name: string;
  labelKey: string;
  labelDefault: string;
  type?: FieldType;
  /** 是否写入 props（false = 仅用于 path/op 等构造） */
  prop?: boolean;
  placeholder?: string;
  options?: Array<{ value: string; labelDefault: string }>;
  defaultValue?: string | ((ctx: FormContext) => string);
}

interface FormContext {
  paragraph: string;
  sheet: string;
  range: string;
  cell: string;
  slide: string;
}

interface ActionDef {
  key: string;
  labelKey: string;
  labelDefault: string;
  fields: FieldDef[];
  build: (
    values: Record<string, string>,
    ctx: FormContext,
  ) => { input: Record<string, unknown> } | { error: string };
}

const BOOL_OPTIONS: Array<{ value: string; labelDefault: string }> = [
  { value: "", labelDefault: "保持不变" },
  { value: "true", labelDefault: "是" },
  { value: "false", labelDefault: "否" },
];

function selectOptions(
  values: Array<[string, string]>,
): Array<{ value: string; labelDefault: string }> {
  return values.map(([value, labelDefault]) => ({ value, labelDefault }));
}

function str(values: Record<string, string>, key: string): string {
  return (values[key] ?? "").trim();
}

function compact(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === "") continue;
    out[key] = value;
  }
  return out;
}

function columnValue(raw: string): string | number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  return /^\d+$/.test(text) ? Number(text) : text;
}

function lengthValue(raw: string): string | number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

function parseJsonArray(
  raw: string,
): { ok: true; value: unknown[] } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "需要 JSON 数组" };
    }
    return { ok: true, value: parsed };
  } catch {
    // @ignore-catch — 弹层输入校验，错误以可读文案返回
    return { ok: false, error: "JSON 格式不正确" };
  }
}

function parseStringList(
  raw: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: false, error: "请填写内容（逗号分隔或 JSON 数组）" };
  if (text.startsWith("[")) {
    const parsed = parseJsonArray(text);
    if (!parsed.ok) return parsed;
    if (parsed.value.some((item) => typeof item !== "string")) {
      return { ok: false, error: "数组元素必须是字符串" };
    }
    return { ok: true, value: parsed.value as string[] };
  }
  const items = text
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) {
    return { ok: false, error: "请填写内容（逗号分隔或 JSON 数组）" };
  }
  return { ok: true, value: items };
}

function parseJsonObject(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "需要 JSON 对象" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    // @ignore-catch — 弹层输入校验，错误以可读文案返回
    return { ok: false, error: "JSON 格式不正确" };
  }
}

function collectProps(
  fields: FieldDef[],
  values: Record<string, string>,
): { ok: true; props: Record<string, unknown> } | { ok: false; error: string } {
  const props: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.prop === false) continue;
    const raw = values[field.name] ?? "";
    const type = field.type ?? "text";
    if (type === "boolean") {
      if (raw === "true") props[field.name] = true;
      else if (raw === "false") props[field.name] = false;
      continue;
    }
    if (type === "number") {
      if (!raw.trim()) continue;
      const num = Number(raw.trim());
      if (!Number.isFinite(num)) {
        return { ok: false, error: `${field.labelDefault} 必须是数字` };
      }
      props[field.name] = num;
      continue;
    }
    if (type === "json") {
      if (!raw.trim()) continue;
      const parsed = parseJsonObject(raw);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      props[field.name] = parsed.value;
      continue;
    }
    if (type === "list") {
      if (!raw.trim()) continue;
      const parsed = parseStringList(raw);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      props[field.name] = parsed.value;
      continue;
    }
    if (raw === "") continue;
    props[field.name] = raw;
  }
  return { ok: true, props };
}

const PARAGRAPH_INDEX_FIELD: FieldDef = {
  name: "paragraph",
  labelKey: "office.editFieldParagraph",
  labelDefault: "段落序号（1-based）",
  prop: false,
  defaultValue: (ctx) => ctx.paragraph,
};

const SHEET_FIELD: FieldDef = {
  name: "sheet",
  labelKey: "office.editFieldSheet",
  labelDefault: "工作表（留空为当前表）",
  defaultValue: (ctx) => ctx.sheet,
};

const RANGE_FIELD: FieldDef = {
  name: "range",
  labelKey: "office.editFieldRange",
  labelDefault: "单元格区域",
  placeholder: "A1:B2",
  defaultValue: (ctx) => ctx.range,
};

const SLIDE_FIELD: FieldDef = {
  name: "slide",
  labelKey: "office.editFieldSlide",
  labelDefault: "幻灯片页码（1-based）",
  prop: false,
  defaultValue: (ctx) => ctx.slide,
};

const FONT_FIELDS: FieldDef[] = [
  {
    name: "bold",
    labelKey: "office.editFieldBold",
    labelDefault: "加粗",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "italic",
    labelKey: "office.editFieldItalic",
    labelDefault: "斜体",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "underline",
    labelKey: "office.editFieldUnderline",
    labelDefault: "下划线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "font_size",
    labelKey: "office.editFieldFontSize",
    labelDefault: "字号（磅）",
    type: "number",
  },
  {
    name: "font_name",
    labelKey: "office.editFieldFontName",
    labelDefault: "字体",
  },
];

const PARAGRAPH_FORMAT_FIELDS: FieldDef[] = [
  PARAGRAPH_INDEX_FIELD,
  ...FONT_FIELDS,
  {
    name: "alignment",
    labelKey: "office.editFieldAlignment",
    labelDefault: "对齐方式",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["left", "左对齐"],
      ["center", "居中"],
      ["right", "右对齐"],
      ["both", "两端对齐"],
    ]),
  },
  {
    name: "color",
    labelKey: "office.editFieldColor",
    labelDefault: "文字颜色",
    placeholder: "#RRGGBB",
  },
  {
    name: "line_spacing",
    labelKey: "office.editFieldLineSpacing",
    labelDefault: "行距（倍数）",
    type: "number",
  },
  {
    name: "space_before",
    labelKey: "office.editFieldSpaceBefore",
    labelDefault: "段前（磅）",
    type: "number",
  },
  {
    name: "space_after",
    labelKey: "office.editFieldSpaceAfter",
    labelDefault: "段后（磅）",
    type: "number",
  },
  {
    name: "left_indent",
    labelKey: "office.editFieldLeftIndent",
    labelDefault: "左缩进（cm）",
    type: "number",
  },
  {
    name: "right_indent",
    labelKey: "office.editFieldRightIndent",
    labelDefault: "右缩进（cm）",
    type: "number",
  },
  {
    name: "first_line_indent",
    labelKey: "office.editFieldFirstLineIndent",
    labelDefault: "首行缩进（cm，负值为悬挂）",
    type: "number",
  },
];

const PAGE_SETUP_FIELDS: FieldDef[] = [
  {
    name: "paper_size",
    labelKey: "office.editFieldPaperSize",
    labelDefault: "纸张",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["A3", "A3"],
      ["A4", "A4"],
      ["A5", "A5"],
      ["Letter", "Letter"],
      ["Legal", "Legal"],
    ]),
  },
  {
    name: "orientation",
    labelKey: "office.editFieldOrientation",
    labelDefault: "方向",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["portrait", "纵向"],
      ["landscape", "横向"],
    ]),
  },
  {
    name: "margin_top",
    labelKey: "office.editFieldMarginTop",
    labelDefault: "上边距（cm）",
    type: "number",
  },
  {
    name: "margin_bottom",
    labelKey: "office.editFieldMarginBottom",
    labelDefault: "下边距（cm）",
    type: "number",
  },
  {
    name: "margin_left",
    labelKey: "office.editFieldMarginLeft",
    labelDefault: "左边距（cm）",
    type: "number",
  },
  {
    name: "margin_right",
    labelKey: "office.editFieldMarginRight",
    labelDefault: "右边距（cm）",
    type: "number",
  },
];

const METADATA_FIELDS: FieldDef[] = [
  { name: "title", labelKey: "office.editFieldTitle", labelDefault: "标题" },
  { name: "author", labelKey: "office.editFieldAuthor", labelDefault: "作者" },
  {
    name: "subject",
    labelKey: "office.editFieldSubject",
    labelDefault: "主题",
  },
  {
    name: "keywords",
    labelKey: "office.editFieldKeywords",
    labelDefault: "关键词（逗号分隔）",
  },
  {
    name: "description",
    labelKey: "office.editFieldDescription",
    labelDefault: "描述",
  },
  {
    name: "category",
    labelKey: "office.editFieldCategory",
    labelDefault: "分类",
  },
];

const FORMAT_CELLS_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  RANGE_FIELD,
  ...FONT_FIELDS,
  {
    name: "font_color",
    labelKey: "office.editFieldFontColor",
    labelDefault: "文字颜色",
    placeholder: "#RRGGBB",
  },
  {
    name: "fill_color",
    labelKey: "office.editFieldFillColor",
    labelDefault: "填充色",
    placeholder: "#RRGGBB",
  },
  {
    name: "horizontal",
    labelKey: "office.editFieldHorizontal",
    labelDefault: "水平对齐",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["left", "左对齐"],
      ["center", "居中"],
      ["right", "右对齐"],
      ["justify", "两端对齐"],
      ["general", "常规"],
    ]),
  },
  {
    name: "vertical",
    labelKey: "office.editFieldVertical",
    labelDefault: "垂直对齐",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["top", "顶部"],
      ["center", "居中"],
      ["bottom", "底部"],
    ]),
  },
  {
    name: "wrap_text",
    labelKey: "office.editFieldWrapText",
    labelDefault: "自动换行",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "number_format",
    labelKey: "office.editFieldNumberFormat",
    labelDefault: "数字格式",
    placeholder: "0.00",
  },
  {
    name: "border_style",
    labelKey: "office.editFieldBorderStyle",
    labelDefault: "边框样式",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["thin", "细线"],
      ["medium", "中等"],
      ["thick", "粗线"],
      ["dashed", "虚线"],
      ["dotted", "点线"],
      ["none", "无边框"],
    ]),
  },
  {
    name: "border_color",
    labelKey: "office.editFieldBorderColor",
    labelDefault: "边框颜色",
    placeholder: "#RRGGBB",
  },
];

const ROW_HEIGHT_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "row",
    labelKey: "office.editFieldRow",
    labelDefault: "行号（1-based）",
    type: "number",
  },
  {
    name: "height",
    labelKey: "office.editFieldHeight",
    labelDefault: "行高（磅）",
    type: "number",
  },
];

const ROW_STRUCTURE_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "row",
    labelKey: "office.editFieldRow",
    labelDefault: "起始行（1-based）",
    type: "number",
  },
  {
    name: "count",
    labelKey: "office.editFieldCount",
    labelDefault: "数量",
    type: "number",
    defaultValue: "1",
  },
];

const COLUMN_STRUCTURE_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "column",
    labelKey: "office.editFieldColumn",
    labelDefault: "起始列（字母或数字）",
    prop: false,
    defaultValue: "A",
  },
  {
    name: "count",
    labelKey: "office.editFieldCount",
    labelDefault: "数量",
    type: "number",
    defaultValue: "1",
  },
];

const FREEZE_PANES_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "row",
    labelKey: "office.editFieldFreezeRows",
    labelDefault: "冻结行数",
    type: "number",
  },
  {
    name: "column",
    labelKey: "office.editFieldFreezeCols",
    labelDefault: "冻结列数",
    prop: false,
    placeholder: "0",
  },
];

const COLUMN_WIDTH_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "column",
    labelKey: "office.editFieldColumn",
    labelDefault: "列（字母或数字）",
    prop: false,
    defaultValue: "A",
  },
  {
    name: "width",
    labelKey: "office.editFieldWidth",
    labelDefault: "列宽",
    type: "number",
  },
];

const FORMAT_SHAPE_FIELDS: FieldDef[] = [
  SLIDE_FIELD,
  {
    name: "shape",
    labelKey: "office.editFieldShape",
    labelDefault: "形状序号（1-based）",
    prop: false,
    defaultValue: "1",
  },
  ...FONT_FIELDS,
  {
    name: "alignment",
    labelKey: "office.editFieldAlignment",
    labelDefault: "对齐方式",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["left", "左对齐"],
      ["center", "居中"],
      ["right", "右对齐"],
      ["justify", "两端对齐"],
    ]),
  },
  {
    name: "color",
    labelKey: "office.editFieldColor",
    labelDefault: "文字颜色",
    placeholder: "#RRGGBB",
  },
  {
    name: "fill_color",
    labelKey: "office.editFieldFillColor",
    labelDefault: "填充色",
    placeholder: "#RRGGBB 或 none",
  },
  {
    name: "line_color",
    labelKey: "office.editFieldLineColor",
    labelDefault: "轮廓颜色",
    placeholder: "#RRGGBB 或 none",
  },
  {
    name: "line_width",
    labelKey: "office.editFieldLineWidth",
    labelDefault: "轮廓宽度（磅）",
    type: "number",
  },
];

const FILL_TEMPLATE_ACTION: ActionDef = {
  key: "fillTemplate",
  labelKey: "office.editActFillTemplate",
  labelDefault: "模板占位符填充",
  fields: [
    {
      name: "data",
      labelKey: "office.editFieldTemplateData",
      labelDefault: "填充数据（JSON 对象）",
      type: "textarea",
      prop: false,
      placeholder: '{"name": "张三", "items": [{"title": "A"}]}',
    },
  ],
  build: (values) => {
    const parsed = parseJsonObject(values.data ?? "");
    if (!parsed.ok) return { error: parsed.error };
    return { input: { op: "fill_template", props: { data: parsed.value } } };
  },
};

const REPLACE_TEXT_ACTION: ActionDef = {
  key: "replaceText",
  labelKey: "office.editActReplaceText",
  labelDefault: "替换文本",
  fields: [
    {
      name: "find",
      labelKey: "office.editFieldFind",
      labelDefault: "旧文本",
    },
    {
      name: "replace",
      labelKey: "office.editFieldReplace",
      labelDefault: "新文本",
    },
  ],
  build: (values) => {
    const find = values.find ?? "";
    if (!find.trim()) return { error: "请填写旧文本" };
    return {
      input: {
        op: "find_replace",
        props: { find, replace: values.replace ?? "" },
      },
    };
  },
};

const DOCX_ACTIONS: ActionDef[] = [
  REPLACE_TEXT_ACTION,
  {
    key: "appendParagraph",
    labelKey: "office.editActAppendParagraph",
    labelDefault: "追加段落",
    fields: [
      {
        name: "text",
        labelKey: "office.editFieldParagraphText",
        labelDefault: "段落文本",
        type: "textarea",
        prop: false,
      },
    ],
    build: (values) => {
      const text = values.text ?? "";
      if (!text.trim()) return { error: "请填写段落文本" };
      return {
        input: { op: "add", parent: "/body", type: "p", props: { text } },
      };
    },
  },
  {
    key: "deleteParagraph",
    labelKey: "office.editActDeleteParagraph",
    labelDefault: "删除段落",
    fields: [PARAGRAPH_INDEX_FIELD],
    build: (values) => {
      const paragraph = str(values, "paragraph");
      if (!paragraph) return { error: "请填写段落序号" };
      return {
        input: { op: "remove", path: `/body/p[${paragraph}]` },
      };
    },
  },
  {
    key: "formatParagraph",
    labelKey: "office.editActFormatParagraph",
    labelDefault: "段落格式",
    fields: PARAGRAPH_FORMAT_FIELDS,
    build: (values) => {
      const paragraph = str(values, "paragraph");
      if (!paragraph) return { error: "请填写段落序号" };
      const collected = collectProps(PARAGRAPH_FORMAT_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return {
        input: {
          op: "format_paragraph",
          path: `/body/p[${paragraph}]`,
          props: collected.props,
        },
      };
    },
  },
  {
    key: "headerFooter",
    labelKey: "office.editActHeaderFooter",
    labelDefault: "页眉页脚",
    fields: [
      {
        name: "header",
        labelKey: "office.editFieldHeader",
        labelDefault: "页眉文本（可空）",
        type: "textarea",
      },
      {
        name: "footer",
        labelKey: "office.editFieldFooter",
        labelDefault: "页脚文本（可空）",
        type: "textarea",
      },
    ],
    build: (values) => {
      const props = compact({
        header:
          values.header && values.header !== "" ? values.header : undefined,
        footer:
          values.footer && values.footer !== "" ? values.footer : undefined,
      });
      if (Object.keys(props).length === 0) {
        return { error: "请至少填写页眉或页脚文本" };
      }
      return { input: { op: "header_footer", props } };
    },
  },
  {
    key: "addTable",
    labelKey: "office.editActAddTable",
    labelDefault: "新建表格",
    fields: [
      {
        name: "rows",
        labelKey: "office.editFieldTableRows",
        labelDefault: "表格内容（JSON 二维数组）",
        type: "textarea",
        prop: false,
        placeholder: '[["姓名","分数"],["张三",90]]',
      },
    ],
    build: (values) => {
      const raw = (values.rows ?? "").trim();
      if (!raw) return { error: "请填写表格内容" };
      const parsed = parseJsonArray(raw);
      if (!parsed.ok) return { error: parsed.error };
      return {
        input: {
          op: "add",
          parent: "/body",
          type: "table",
          props: { rows: parsed.value },
        },
      };
    },
  },
  {
    key: "tableRows",
    labelKey: "office.editActTableRows",
    labelDefault: "表格行/列增删",
    fields: [
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "appendRow",
        options: selectOptions([
          ["appendRow", "追加行"],
          ["removeRow", "删除行"],
          ["addColumn", "添加列"],
          ["removeColumn", "删除列"],
        ]),
      },
      {
        name: "table",
        labelKey: "office.editFieldTableIndex",
        labelDefault: "表格序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "index",
        labelKey: "office.editFieldRowColIndex",
        labelDefault: "行/列序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "values",
        labelKey: "office.editFieldValues",
        labelDefault: "新增内容（逗号分隔或 JSON 数组）",
        prop: false,
        placeholder: "值1，值2",
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "appendRow";
      const table = str(values, "table") || "1";
      const index = str(values, "index") || "1";
      if (mode === "appendRow" || mode === "addColumn") {
        const parsed = parseStringList(values.values ?? "");
        if (!parsed.ok) return { error: parsed.error };
        return {
          input: {
            op: "add",
            parent: `/body/tbl[${table}]`,
            type: mode === "appendRow" ? "row" : "column",
            props: { values: parsed.value },
          },
        };
      }
      const target =
        mode === "removeRow"
          ? `/body/tbl[${table}]/row[${index}]`
          : `/body/tbl[${table}]/col[${index}]`;
      return { input: { op: "remove", path: target } };
    },
  },
  {
    key: "pageBreak",
    labelKey: "office.editActPageBreak",
    labelDefault: "插入分页符",
    fields: [],
    build: () => ({
      input: { op: "add", parent: "/body", type: "page_break" },
    }),
  },
  {
    key: "mergeTableCells",
    labelKey: "office.editActMergeTableCells",
    labelDefault: "表格单元格合并/取消合并",
    fields: [
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "merge",
        options: selectOptions([
          ["merge", "合并"],
          ["unmerge", "取消合并"],
        ]),
      },
      {
        name: "table",
        labelKey: "office.editFieldTableIndex",
        labelDefault: "表格序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "row",
        labelKey: "office.editFieldRowIndex",
        labelDefault: "起始行（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "cell",
        labelKey: "office.editFieldCellIndex",
        labelDefault: "起始列（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "rows",
        labelKey: "office.editFieldMergeRows",
        labelDefault: "合并行数",
        type: "number",
        prop: false,
      },
      {
        name: "cols",
        labelKey: "office.editFieldMergeCols",
        labelDefault: "合并列数",
        type: "number",
        prop: false,
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "merge";
      const path = `/body/tbl[${str(values, "table") || "1"}]/row[${
        str(values, "row") || "1"
      }]/cell[${str(values, "cell") || "1"}]`;
      if (mode === "unmerge") {
        return { input: { op: "unmerge_table_cells", path } };
      }
      const props: Record<string, unknown> = {};
      if (str(values, "rows")) props.rows = Number(str(values, "rows"));
      if (str(values, "cols")) props.cols = Number(str(values, "cols"));
      if (!Number.isFinite(props.rows as number) && props.rows !== undefined) {
        return { error: "合并行数必须是数字" };
      }
      if (!Number.isFinite(props.cols as number) && props.cols !== undefined) {
        return { error: "合并列数必须是数字" };
      }
      return {
        input: { op: "merge_table_cells", path, props },
      };
    },
  },
  {
    key: "pageSetup",
    labelKey: "office.editActPageSetup",
    labelDefault: "页面设置",
    fields: PAGE_SETUP_FIELDS,
    build: (values) => {
      const collected = collectProps(PAGE_SETUP_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      if (Object.keys(collected.props).length === 0) {
        return { error: "请至少填写一项页面设置" };
      }
      return { input: { op: "page_setup", props: collected.props } };
    },
  },
  {
    key: "metadata",
    labelKey: "office.editActMetadata",
    labelDefault: "文档属性",
    fields: METADATA_FIELDS,
    build: (values) => {
      const collected = collectProps(METADATA_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      if (Object.keys(collected.props).length === 0) {
        return { error: "请至少填写一项文档属性" };
      }
      return { input: { op: "set_metadata", props: collected.props } };
    },
  },
  FILL_TEMPLATE_ACTION,
];

const XLSX_ACTIONS: ActionDef[] = [
  {
    key: "formatCells",
    labelKey: "office.editActFormatCells",
    labelDefault: "单元格格式",
    fields: FORMAT_CELLS_FIELDS,
    build: (values) => {
      const collected = collectProps(FORMAT_CELLS_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      if (!str(values, "range")) return { error: "请填写单元格区域" };
      return { input: { op: "format_cells", props: collected.props } };
    },
  },
  {
    key: "clearRange",
    labelKey: "office.editActClearRange",
    labelDefault: "清空区域内容",
    fields: [SHEET_FIELD, RANGE_FIELD],
    build: (values) => {
      const range = str(values, "range");
      if (!range) return { error: "请填写单元格区域" };
      return {
        input: {
          op: "clear_range",
          props: compact({ range, sheet: str(values, "sheet") }),
        },
      };
    },
  },
  {
    key: "setFormula",
    labelKey: "office.editActSetFormula",
    labelDefault: "写入公式",
    fields: [
      {
        name: "sheet",
        labelKey: "office.editFieldSheet",
        labelDefault: "工作表",
        prop: false,
        defaultValue: (ctx) => ctx.sheet,
      },
      {
        name: "cell",
        labelKey: "office.editFieldCell",
        labelDefault: "单元格",
        prop: false,
        placeholder: "A1",
        defaultValue: (ctx) => ctx.cell,
      },
      {
        name: "formula",
        labelKey: "office.editFieldFormula",
        labelDefault: "公式",
        prop: false,
        placeholder: "=SUM(A1:A3)",
      },
    ],
    build: (values) => {
      const sheet = str(values, "sheet");
      const cell = str(values, "cell").toUpperCase();
      const formula = str(values, "formula");
      if (!sheet || !cell) return { error: "请填写工作表与单元格" };
      if (!formula) return { error: "请填写公式" };
      return {
        input: {
          op: "set_formula",
          path: `/${sheet}/${cell}`,
          props: { formula },
        },
      };
    },
  },
  {
    key: "mergeCells",
    labelKey: "office.editActMergeCells",
    labelDefault: "合并单元格",
    fields: [SHEET_FIELD, RANGE_FIELD],
    build: (values) => {
      const range = str(values, "range");
      if (!range) return { error: "请填写单元格区域" };
      return {
        input: {
          op: "merge_cells",
          props: compact({ range, sheet: str(values, "sheet") }),
        },
      };
    },
  },
  {
    key: "unmergeCells",
    labelKey: "office.editActUnmergeCells",
    labelDefault: "取消合并单元格",
    fields: [SHEET_FIELD, RANGE_FIELD],
    build: (values) => {
      const range = str(values, "range");
      if (!range) return { error: "请填写单元格区域" };
      return {
        input: {
          op: "unmerge_cells",
          props: compact({ range, sheet: str(values, "sheet") }),
        },
      };
    },
  },
  {
    key: "autoFilter",
    labelKey: "office.editActAutoFilter",
    labelDefault: "自动筛选",
    fields: [
      SHEET_FIELD,
      {
        ...RANGE_FIELD,
        labelDefault: "筛选区域（留空清除）",
      },
    ],
    build: (values) => ({
      input: {
        op: "auto_filter",
        props: compact({
          range: str(values, "range"),
          sheet: str(values, "sheet"),
        }),
      },
    }),
  },
  {
    key: "rowHeight",
    labelKey: "office.editActRowHeight",
    labelDefault: "行高",
    fields: ROW_HEIGHT_FIELDS,
    build: (values) => {
      const collected = collectProps(ROW_HEIGHT_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return { input: { op: "row_height", props: collected.props } };
    },
  },
  {
    key: "insertRows",
    labelKey: "office.editActInsertRows",
    labelDefault: "插入行",
    fields: ROW_STRUCTURE_FIELDS,
    build: (values) => {
      const collected = collectProps(ROW_STRUCTURE_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return { input: { op: "insert_rows", props: collected.props } };
    },
  },
  {
    key: "deleteRows",
    labelKey: "office.editActDeleteRows",
    labelDefault: "删除行",
    fields: ROW_STRUCTURE_FIELDS,
    build: (values) => {
      const collected = collectProps(ROW_STRUCTURE_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return { input: { op: "delete_rows", props: collected.props } };
    },
  },
  {
    key: "insertColumns",
    labelKey: "office.editActInsertColumns",
    labelDefault: "插入列",
    fields: COLUMN_STRUCTURE_FIELDS,
    build: (values) => {
      const column = columnValue(values.column ?? "");
      if (column === undefined) return { error: "请填写起始列" };
      const collected = collectProps(COLUMN_STRUCTURE_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return {
        input: {
          op: "insert_columns",
          props: { ...collected.props, column },
        },
      };
    },
  },
  {
    key: "deleteColumns",
    labelKey: "office.editActDeleteColumns",
    labelDefault: "删除列",
    fields: COLUMN_STRUCTURE_FIELDS,
    build: (values) => {
      const column = columnValue(values.column ?? "");
      if (column === undefined) return { error: "请填写起始列" };
      const collected = collectProps(COLUMN_STRUCTURE_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return {
        input: {
          op: "delete_columns",
          props: { ...collected.props, column },
        },
      };
    },
  },
  {
    key: "hideRowsCols",
    labelKey: "office.editActHideRowsCols",
    labelDefault: "隐藏/显示行或列",
    fields: [
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "hideRows",
        options: selectOptions([
          ["hideRows", "隐藏行"],
          ["showRows", "显示行"],
          ["hideColumns", "隐藏列"],
          ["showColumns", "显示列"],
        ]),
      },
      SHEET_FIELD,
      {
        name: "rows",
        labelKey: "office.editFieldRows",
        labelDefault: "行范围（如 2-3,5）",
        prop: false,
      },
      {
        name: "columns",
        labelKey: "office.editFieldColumns",
        labelDefault: "列范围（如 B:C）",
        prop: false,
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "hideRows";
      const isRows = mode === "hideRows" || mode === "showRows";
      const rangeValue = str(values, isRows ? "rows" : "columns");
      if (!rangeValue) {
        return { error: isRows ? "请填写行范围" : "请填写列范围" };
      }
      return {
        input: {
          op: isRows ? "hide_rows" : "hide_columns",
          props: compact({
            [isRows ? "rows" : "columns"]: rangeValue,
            sheet: str(values, "sheet"),
            hidden: mode.startsWith("show") ? false : true,
          }),
        },
      };
    },
  },
  {
    key: "freezePanes",
    labelKey: "office.editActFreezePanes",
    labelDefault: "冻结窗格",
    fields: FREEZE_PANES_FIELDS,
    build: (values) => {
      const collected = collectProps(FREEZE_PANES_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      const column = columnValue(values.column ?? "");
      if (typeof column === "string") {
        return { error: "冻结列数请填写数字" };
      }
      const props = { ...collected.props };
      if (column !== undefined) props.column = column;
      return { input: { op: "freeze_panes", props } };
    },
  },
  {
    key: "columnWidth",
    labelKey: "office.editActColumnWidth",
    labelDefault: "列宽",
    fields: COLUMN_WIDTH_FIELDS,
    build: (values) => {
      const column = columnValue(values.column ?? "");
      if (column === undefined) return { error: "请填写列" };
      const collected = collectProps(COLUMN_WIDTH_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return {
        input: {
          op: "column_width",
          props: { ...collected.props, column },
        },
      };
    },
  },
  {
    key: "sheetManage",
    labelKey: "office.editActSheetManage",
    labelDefault: "管理工作表",
    fields: [
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "add",
        options: selectOptions([
          ["add", "新增"],
          ["rename", "重命名"],
          ["delete", "删除"],
        ]),
      },
      {
        name: "name",
        labelKey: "office.editFieldSheetName",
        labelDefault: "工作表名",
        prop: false,
      },
      {
        name: "old_name",
        labelKey: "office.editFieldOldSheetName",
        labelDefault: "原工作表名",
        prop: false,
      },
      {
        name: "new_name",
        labelKey: "office.editFieldNewSheetName",
        labelDefault: "新工作表名",
        prop: false,
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "add";
      if (mode === "rename") {
        return {
          input: {
            op: "rename_sheet",
            props: {
              old_name: str(values, "old_name"),
              new_name: str(values, "new_name"),
            },
          },
        };
      }
      return {
        input: {
          op: mode === "add" ? "add_sheet" : "delete_sheet",
          props: { name: str(values, "name") },
        },
      };
    },
  },
  REPLACE_TEXT_ACTION,
  FILL_TEMPLATE_ACTION,
];

const PPTX_ACTIONS: ActionDef[] = [
  REPLACE_TEXT_ACTION,
  {
    key: "addTextbox",
    labelKey: "office.editActAddTextbox",
    labelDefault: "插入文本框",
    fields: [
      SLIDE_FIELD,
      {
        name: "text",
        labelKey: "office.editFieldTextboxText",
        labelDefault: "文本框内容",
        type: "textarea",
        prop: false,
      },
      {
        name: "x",
        labelKey: "office.editFieldX",
        labelDefault: "X 坐标（如 1in / 2.5cm）",
        prop: false,
      },
      {
        name: "y",
        labelKey: "office.editFieldY",
        labelDefault: "Y 坐标（如 1in / 2.5cm）",
        prop: false,
      },
      {
        name: "width",
        labelKey: "office.editFieldWidth",
        labelDefault: "宽度",
        prop: false,
      },
      {
        name: "height",
        labelKey: "office.editFieldHeight",
        labelDefault: "高度",
        prop: false,
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const text = values.text ?? "";
      if (!text.trim()) return { error: "请填写文本框内容" };
      return {
        input: {
          op: "add",
          parent: `/slide[${slide}]`,
          type: "textbox",
          props: compact({
            text,
            x: lengthValue(values.x ?? ""),
            y: lengthValue(values.y ?? ""),
            width: lengthValue(values.width ?? ""),
            height: lengthValue(values.height ?? ""),
          }),
        },
      };
    },
  },
  {
    key: "deleteShape",
    labelKey: "office.editActDeleteShape",
    labelDefault: "删除形状",
    fields: [
      SLIDE_FIELD,
      {
        name: "shape",
        labelKey: "office.editFieldShape",
        labelDefault: "形状序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const shape = str(values, "shape") || "1";
      return {
        input: {
          op: "remove",
          path: `/slide[${slide}]/shape[${shape}]`,
        },
      };
    },
  },
  {
    key: "formatShape",
    labelKey: "office.editActFormatShape",
    labelDefault: "形状文本格式",
    fields: FORMAT_SHAPE_FIELDS,
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const collected = collectProps(FORMAT_SHAPE_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      return {
        input: {
          op: "format_shape",
          path: `/slide[${slide}]/shape[${str(values, "shape") || "1"}]`,
          props: collected.props,
        },
      };
    },
  },
  {
    key: "slideNotes",
    labelKey: "office.editActSlideNotes",
    labelDefault: "演讲者备注",
    fields: [
      SLIDE_FIELD,
      {
        name: "text",
        labelKey: "office.editFieldNotesText",
        labelDefault: "备注内容",
        type: "textarea",
        prop: false,
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      return {
        input: {
          op: "slide_notes",
          props: { index: Number(slide), text: values.text ?? "" },
        },
      };
    },
  },
  {
    key: "slideBackground",
    labelKey: "office.editActSlideBackground",
    labelDefault: "幻灯片背景",
    fields: [
      SLIDE_FIELD,
      {
        name: "color",
        labelKey: "office.editFieldBackgroundColor",
        labelDefault: "背景色（#RRGGBB 或 none 清除）",
        placeholder: "none",
        prop: false,
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      return {
        input: {
          op: "slide_background",
          props: {
            index: Number(slide),
            color: str(values, "color"),
          },
        },
      };
    },
  },
  {
    key: "slideSize",
    labelKey: "office.editActSlideSize",
    labelDefault: "幻灯片尺寸",
    fields: [
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "方式",
        type: "select",
        prop: false,
        defaultValue: "preset",
        options: selectOptions([
          ["preset", "预设比例"],
          ["custom", "自定义尺寸"],
        ]),
      },
      {
        name: "preset",
        labelKey: "office.editFieldPreset",
        labelDefault: "预设比例",
        prop: false,
        defaultValue: "16:9",
        options: selectOptions([
          ["", "不使用"],
          ["16:9", "16:9"],
          ["4:3", "4:3"],
        ]),
      },
      {
        name: "width",
        labelKey: "office.editFieldWidth",
        labelDefault: "宽度（如 10in / 25.4cm）",
        prop: false,
      },
      {
        name: "height",
        labelKey: "office.editFieldHeight",
        labelDefault: "高度（如 5in / 19cm）",
        prop: false,
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "preset";
      if (mode === "preset") {
        const preset = str(values, "preset");
        if (!preset) return { error: "请选择预设比例" };
        return { input: { op: "slide_size", props: { preset } } };
      }
      const width = str(values, "width");
      const height = str(values, "height");
      if (!width || !height) return { error: "请填写宽度与高度" };
      return { input: { op: "slide_size", props: { width, height } } };
    },
  },
  {
    key: "slideAdd",
    labelKey: "office.editActSlideAdd",
    labelDefault: "新增幻灯片",
    fields: [
      {
        name: "after",
        labelKey: "office.editFieldAfterSlide",
        labelDefault: "插入到第几页之后（留空末尾）",
        type: "number",
        prop: false,
        defaultValue: (ctx) => ctx.slide,
      },
    ],
    build: (values) => {
      const after = str(values, "after");
      return {
        input: {
          op: "slide_add",
          props: after ? { after: Number(after) } : {},
        },
      };
    },
  },
  {
    key: "slideDuplicate",
    labelKey: "office.editActSlideDuplicate",
    labelDefault: "复制幻灯片",
    fields: [SLIDE_FIELD],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      return {
        input: { op: "slide_duplicate", props: { index: Number(slide) } },
      };
    },
  },
  {
    key: "slideReorder",
    labelKey: "office.editActSlideReorder",
    labelDefault: "重排幻灯片",
    fields: [
      {
        name: "order",
        labelKey: "office.editFieldOrder",
        labelDefault: "新顺序（逗号分隔，如 3,1,2）",
        prop: false,
      },
    ],
    build: (values) => {
      const parsed = parseStringList(values.order ?? "");
      if (!parsed.ok) return { error: parsed.error };
      const order = parsed.value.map((item) => Number(item));
      if (order.some((item) => !Number.isInteger(item))) {
        return { error: "顺序必须是整数页码" };
      }
      return { input: { op: "slide_reorder", props: { order } } };
    },
  },
  {
    key: "slideDelete",
    labelKey: "office.editActSlideDelete",
    labelDefault: "删除幻灯片",
    fields: [SLIDE_FIELD],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      return {
        input: { op: "slide_delete", props: { index: Number(slide) } },
      };
    },
  },
  FILL_TEMPLATE_ACTION,
];

function actionsForFile(fileName: string): ActionDef[] {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "docx") return DOCX_ACTIONS;
  if (ext === "xlsx") return XLSX_ACTIONS;
  if (ext === "pptx") return PPTX_ACTIONS;
  return [];
}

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
  pageSetup: PencilRuler,
  metadata: Info,
  fillTemplate: Sparkles,
  formatCells: Palette,
  clearRange: Eraser,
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
  formatShape: Type,
  slideNotes: FileText,
  addTextbox: TextCursorInput,
  deleteShape: Trash2,
  slideBackground: Palette,
  slideSize: Maximize2,
  slideAdd: Plus,
  slideDuplicate: Copy,
  slideReorder: ListOrdered,
  slideDelete: Trash2,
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
      actionKeys: ["addTable", "tableRows", "mergeTableCells"],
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
      actionKeys: ["sheetManage"],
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
      actionKeys: ["addTextbox", "deleteShape"],
    },
    {
      key: "slides",
      labelKey: "office.editGroupSlides",
      labelDefault: "幻灯片",
      actionKeys: ["slideAdd", "slideDuplicate", "slideReorder", "slideDelete"],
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
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [popoverLeft, setPopoverLeft] = useState(4);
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
        return;
      }
      const headline =
        result.output?.split("\n")[0]?.trim() ||
        t("office.editToolSuccess", "编辑已应用");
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
                onChange={(next) =>
                  setValues((prev) => ({ ...prev, [field.name]: next }))
                }
              />
            </label>
          ))}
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
  onChange,
}: {
  field: FieldDef;
  value: string;
  onChange: (value: string) => void;
}) {
  const baseClass =
    "w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100";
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
    <input
      data-testid={`office-edit-field-${field.name}`}
      type={field.type === "number" ? "number" : "text"}
      value={value}
      placeholder={field.placeholder}
      onChange={(event) => onChange(event.target.value)}
      className={baseClass}
    />
  );
}
