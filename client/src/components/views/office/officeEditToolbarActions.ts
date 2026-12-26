/**
 * Office 编辑工具栏动作定义（自 OfficeEditToolbar.tsx 拆出，保持 <2000 行门禁）。
 * 仅含纯数据/构造逻辑，不依赖 React 组件。
 */

export type FieldType =
  "text" | "textarea" | "number" | "boolean" | "select" | "json" | "list";

export interface FieldDef {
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

export interface FormContext {
  paragraph: string;
  sheet: string;
  range: string;
  cell: string;
  slide: string;
}

export interface ActionDef {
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
    name: "strike",
    labelKey: "office.editFieldStrike",
    labelDefault: "删除线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "vertical_align",
    labelKey: "office.editFieldVerticalScript",
    labelDefault: "字符上下标",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["superscript", "上标"],
      ["subscript", "下标"],
      ["baseline", "正常"],
    ]),
  },
  {
    name: "all_caps",
    labelKey: "office.editFieldAllCaps",
    labelDefault: "全部大写",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "small_caps",
    labelKey: "office.editFieldSmallCaps",
    labelDefault: "小型大写",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "highlight_color",
    labelKey: "office.editFieldHighlightColor",
    labelDefault: "高亮色",
    placeholder: "#RRGGBB 或 none",
  },
  {
    name: "letter_spacing",
    labelKey: "office.editFieldLetterSpacing",
    labelDefault: "字符间距（磅）",
    type: "number",
  },
  {
    name: "line_spacing_rule",
    labelKey: "office.editFieldLineSpacingRule",
    labelDefault: "行距规则",
    type: "select",
    options: selectOptions([
      ["", "保持不变（默认倍数）"],
      ["multiple", "倍数"],
      ["exact", "固定值（磅）"],
      ["atLeast", "最小值（磅）"],
    ]),
  },
  {
    name: "line_spacing",
    labelKey: "office.editFieldLineSpacing",
    labelDefault: "行距（数值，按规则解释）",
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
  {
    name: "paragraph_shading",
    labelKey: "office.editFieldParagraphShading",
    labelDefault: "段落底纹",
    placeholder: "#RRGGBB 或 none",
  },
  {
    name: "paragraph_border_style",
    labelKey: "office.editFieldBorderStyle",
    labelDefault: "边框样式",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["single", "单线"],
      ["double", "双线"],
      ["dashed", "虚线"],
      ["dotted", "点线"],
      ["none", "无边框"],
    ]),
  },
  {
    name: "paragraph_border_color",
    labelKey: "office.editFieldBorderColor",
    labelDefault: "边框颜色",
    placeholder: "#RRGGBB",
  },
  {
    name: "paragraph_border_size",
    labelKey: "office.editFieldBorderSize",
    labelDefault: "边框粗细（磅）",
    type: "number",
  },
  {
    name: "page_break_before",
    labelKey: "office.editFieldPageBreakBefore",
    labelDefault: "段前分页",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "keep_with_next",
    labelKey: "office.editFieldKeepWithNext",
    labelDefault: "与下段同页",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "keep_lines_together",
    labelKey: "office.editFieldKeepLinesTogether",
    labelDefault: "段中不分页",
    type: "boolean",
    options: BOOL_OPTIONS,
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
    name: "strike",
    labelKey: "office.editFieldStrike",
    labelDefault: "删除线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "locked",
    labelKey: "office.editFieldLocked",
    labelDefault: "锁定单元格",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "formula_hidden",
    labelKey: "office.editFieldFormulaHidden",
    labelDefault: "隐藏公式",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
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
    name: "text_rotation",
    labelKey: "office.editFieldTextRotation",
    labelDefault: "文字旋转（0–180°）",
    type: "number",
  },
  {
    name: "indent",
    labelKey: "office.editFieldIndent",
    labelDefault: "缩进级别",
    type: "number",
  },
  {
    name: "shrink_to_fit",
    labelKey: "office.editFieldShrinkToFit",
    labelDefault: "缩小字体填充",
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
  {
    name: "x",
    labelKey: "office.editFieldX",
    labelDefault: "X 坐标（如 1in / 2.5cm）",
  },
  {
    name: "y",
    labelKey: "office.editFieldY",
    labelDefault: "Y 坐标（如 1in / 2.5cm）",
  },
  {
    name: "width",
    labelKey: "office.editFieldWidth",
    labelDefault: "宽度",
  },
  {
    name: "height",
    labelKey: "office.editFieldHeight",
    labelDefault: "高度",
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
    name: "strike",
    labelKey: "office.editFieldStrike",
    labelDefault: "删除线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "highlight_color",
    labelKey: "office.editFieldHighlightColor",
    labelDefault: "高亮色",
    placeholder: "#RRGGBB 或 none",
  },
  {
    name: "text_case",
    labelKey: "office.editFieldTextCase",
    labelDefault: "文本大小写",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["none", "正常"],
      ["all", "全部大写"],
      ["small", "小型大写"],
    ]),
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
  {
    name: "fill_transparency",
    labelKey: "office.editFieldFillTransparency",
    labelDefault: "填充透明度（0–100%）",
    type: "number",
  },
  {
    name: "line_transparency",
    labelKey: "office.editFieldLineTransparency",
    labelDefault: "轮廓透明度（0–100%）",
    type: "number",
  },
  {
    name: "line_dash",
    labelKey: "office.editFieldLineDash",
    labelDefault: "线条样式",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["solid", "实线"],
      ["dot", "点线"],
      ["dash", "虚线"],
      ["lgDash", "长虚线"],
    ]),
  },
  {
    name: "line_head_arrow",
    labelKey: "office.editFieldLineHeadArrow",
    labelDefault: "线条起点箭头",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["none", "无"],
      ["triangle", "三角"],
      ["stealth", "燕尾"],
      ["diamond", "菱形"],
      ["oval", "椭圆"],
      ["arrow", "箭头"],
    ]),
  },
  {
    name: "line_tail_arrow",
    labelKey: "office.editFieldLineTailArrow",
    labelDefault: "线条终点箭头",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["none", "无"],
      ["triangle", "三角"],
      ["stealth", "燕尾"],
      ["diamond", "菱形"],
      ["oval", "椭圆"],
      ["arrow", "箭头"],
    ]),
  },
  {
    name: "text_anchor",
    labelKey: "office.editFieldTextAnchor",
    labelDefault: "文本垂直锚点",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["top", "顶部"],
      ["middle", "居中"],
      ["bottom", "底部"],
    ]),
  },
  {
    name: "text_wrap",
    labelKey: "office.editFieldTextWrap",
    labelDefault: "文本换行",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["square", "方形换行"],
      ["none", "不换行"],
    ]),
  },
  {
    name: "text_direction",
    labelKey: "office.editFieldTextDirection",
    labelDefault: "文本方向",
    type: "select",
    options: selectOptions([
      ["", "保持不变"],
      ["horizontal", "水平"],
      ["vertical", "竖排"],
      ["vertical270", "竖排（旋转 270°）"],
    ]),
  },
  {
    name: "shape_name",
    labelKey: "office.editFieldShapeName",
    labelDefault: "形状名称（可选）",
  },
  {
    name: "alt_text",
    labelKey: "office.editFieldAltText",
    labelDefault: "替代文字 Alt（可选）",
  },
  {
    name: "rotation",
    labelKey: "office.editFieldRotation",
    labelDefault: "旋转角度（度）",
    type: "number",
  },
  {
    name: "flip_h",
    labelKey: "office.editFieldFlipH",
    labelDefault: "水平翻转",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "flip_v",
    labelKey: "office.editFieldFlipV",
    labelDefault: "垂直翻转",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "shadow",
    labelKey: "office.editFieldShadow",
    labelDefault: "阴影",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "shadow_color",
    labelKey: "office.editFieldShadowColor",
    labelDefault: "阴影颜色",
    placeholder: "#RRGGBB",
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
          ["insertRow", "在指定行前插入行"],
          ["removeRow", "删除行"],
          ["addColumn", "添加列"],
          ["insertColumn", "在指定列前插入列"],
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
      if (
        mode === "appendRow" ||
        mode === "addColumn" ||
        mode === "insertRow" ||
        mode === "insertColumn"
      ) {
        const parsed = parseStringList(values.values ?? "");
        if (!parsed.ok) return { error: parsed.error };
        const isRow = mode === "appendRow" || mode === "insertRow";
        const props: Record<string, unknown> = { values: parsed.value };
        if (mode === "insertRow" || mode === "insertColumn") {
          const idx = Number(index);
          if (!Number.isInteger(idx) || idx < 1) {
            return { error: "行/列序号必须是正整数" };
          }
          props.index = idx;
        }
        return {
          input: {
            op: "add",
            parent: `/body/tbl[${table}]`,
            type: isRow ? "row" : "column",
            props,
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
    key: "tableCell",
    labelKey: "office.editActTableCell",
    labelDefault: "单元格样式",
    fields: [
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
        name: "fill_color",
        labelKey: "office.editFieldFillColor",
        labelDefault: "填充色",
        placeholder: "#RRGGBB 或 none",
      },
      {
        name: "vertical_alignment",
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
        name: "horizontal_alignment",
        labelKey: "office.editFieldHorizontal",
        labelDefault: "水平对齐",
        type: "select",
        options: selectOptions([
          ["", "保持不变"],
          ["left", "左对齐"],
          ["center", "居中"],
          ["right", "右对齐"],
        ]),
      },
      {
        name: "border_style",
        labelKey: "office.editFieldBorderStyle",
        labelDefault: "边框样式",
        type: "select",
        options: selectOptions([
          ["", "保持不变"],
          ["single", "单线"],
          ["double", "双线"],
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
      {
        name: "border_size",
        labelKey: "office.editFieldBorderSize",
        labelDefault: "边框粗细（磅）",
        type: "number",
      },
      {
        name: "margin_top",
        labelKey: "office.editFieldCellMarginTop",
        labelDefault: "上内边距（cm）",
        type: "number",
      },
      {
        name: "margin_bottom",
        labelKey: "office.editFieldCellMarginBottom",
        labelDefault: "下内边距（cm）",
        type: "number",
      },
      {
        name: "margin_left",
        labelKey: "office.editFieldCellMarginLeft",
        labelDefault: "左内边距（cm）",
        type: "number",
      },
      {
        name: "margin_right",
        labelKey: "office.editFieldCellMarginRight",
        labelDefault: "右内边距（cm）",
        type: "number",
      },
    ],
    build: (values) => {
      const props: Record<string, unknown> = {};
      const fillColor = str(values, "fill_color");
      if (fillColor) props.fill_color = fillColor;
      const vertical = str(values, "vertical_alignment");
      if (vertical) props.vertical_alignment = vertical;
      const horizontal = str(values, "horizontal_alignment");
      if (horizontal) props.horizontal_alignment = horizontal;
      const borderStyle = str(values, "border_style");
      if (borderStyle) props.border_style = borderStyle;
      const borderColor = str(values, "border_color");
      if (borderColor) props.border_color = borderColor;
      const borderSize = str(values, "border_size");
      if (borderSize) {
        const parsed = Number(borderSize);
        if (!Number.isFinite(parsed)) {
          return { error: "边框粗细必须是数字" };
        }
        props.border_size = parsed;
      }
      const marginFields: Array<[string, string]> = [
        ["margin_top", "上内边距"],
        ["margin_bottom", "下内边距"],
        ["margin_left", "左内边距"],
        ["margin_right", "右内边距"],
      ];
      for (const [key, label] of marginFields) {
        const raw = str(values, key);
        if (!raw) continue;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) {
          return { error: `${label}必须是数字` };
        }
        props[key] = parsed;
      }
      if (Object.keys(props).length === 0) {
        return { error: "请至少填写一项单元格样式" };
      }
      const path = `/body/tbl[${str(values, "table") || "1"}]/row[${
        str(values, "row") || "1"
      }]/cell[${str(values, "cell") || "1"}]`;
      return { input: { op: "format_table_cell", path, props } };
    },
  },
  {
    key: "tableFormat",
    labelKey: "office.editActTableFormat",
    labelDefault: "表格对齐与首行重复",
    fields: [
      {
        name: "table",
        labelKey: "office.editFieldTableIndex",
        labelDefault: "表格序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "alignment",
        labelKey: "office.editFieldAlignment",
        labelDefault: "表格对齐",
        type: "select",
        prop: false,
        options: selectOptions([
          ["", "保持不变"],
          ["left", "左对齐"],
          ["center", "居中"],
          ["right", "右对齐"],
        ]),
      },
      {
        name: "repeat_header",
        labelKey: "office.editFieldRepeatHeader",
        labelDefault: "首行重复（跨页表头）",
        type: "boolean",
        prop: false,
        options: BOOL_OPTIONS,
      },
      {
        name: "cant_split_rows",
        labelKey: "office.editFieldCantSplit",
        labelDefault: "行不跨页断行",
        type: "boolean",
        prop: false,
        options: BOOL_OPTIONS,
      },
      {
        name: "border_style",
        labelKey: "office.editFieldBorderStyle",
        labelDefault: "边框样式",
        type: "select",
        prop: false,
        options: selectOptions([
          ["", "保持不变"],
          ["single", "单线"],
          ["double", "双线"],
          ["dashed", "虚线"],
          ["dotted", "点线"],
          ["none", "无边框"],
        ]),
      },
      {
        name: "border_color",
        labelKey: "office.editFieldBorderColor",
        labelDefault: "边框颜色",
        prop: false,
        placeholder: "#RRGGBB",
      },
      {
        name: "border_size",
        labelKey: "office.editFieldBorderSize",
        labelDefault: "边框粗细（磅）",
        type: "number",
        prop: false,
      },
    ],
    build: (values) => {
      const props: Record<string, unknown> = {};
      const alignment = str(values, "alignment");
      if (alignment) props.alignment = alignment;
      const repeat = str(values, "repeat_header");
      if (repeat === "true") props.repeat_header = true;
      else if (repeat === "false") props.repeat_header = false;
      const cantSplit = str(values, "cant_split_rows");
      if (cantSplit === "true") props.cant_split_rows = true;
      else if (cantSplit === "false") props.cant_split_rows = false;
      const borderStyle = str(values, "border_style");
      if (borderStyle) props.border_style = borderStyle;
      const borderColor = str(values, "border_color");
      if (borderColor) props.border_color = borderColor;
      const borderSizeRaw = str(values, "border_size");
      if (borderSizeRaw) {
        const borderSize = Number(borderSizeRaw);
        if (!Number.isFinite(borderSize)) {
          return { error: "请填写有效的边框粗细（磅）" };
        }
        props.border_size = borderSize;
      }
      if (Object.keys(props).length === 0) {
        return {
          error: "请至少填写表格对齐、首行重复、行不跨页或边框样式",
        };
      }
      const table = str(values, "table") || "1";
      return {
        input: { op: "format_table", path: `/body/tbl[${table}]`, props },
      };
    },
  },
  {
    key: "tableRowHeight",
    labelKey: "office.editActTableRowHeight",
    labelDefault: "表格行高",
    fields: [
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
        name: "height",
        labelKey: "office.editFieldRowHeightCm",
        labelDefault: "行高（cm）",
        type: "number",
      },
      {
        name: "rule",
        labelKey: "office.editFieldHeightRule",
        labelDefault: "高度规则",
        type: "select",
        defaultValue: "atLeast",
        options: selectOptions([
          ["atLeast", "最小值"],
          ["exact", "固定值"],
        ]),
      },
    ],
    build: (values) => {
      const height = Number(str(values, "height"));
      if (!str(values, "height") || !Number.isFinite(height)) {
        return { error: "请填写表格行高（cm）" };
      }
      const rule = str(values, "rule") || "atLeast";
      const path = `/body/tbl[${str(values, "table") || "1"}]/row[${
        str(values, "row") || "1"
      }]`;
      return {
        input: { op: "set_table_row_height", path, props: { height, rule } },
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

const SHEET_VIEW_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  {
    name: "show_gridlines",
    labelKey: "office.editFieldShowGridlines",
    labelDefault: "显示网格线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "zoom",
    labelKey: "office.editFieldZoom",
    labelDefault: "缩放比例（10–400%）",
    type: "number",
  },
];

const SHEET_PAGE_SETUP_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  ...PAGE_SETUP_FIELDS,
  {
    name: "margin_header",
    labelKey: "office.editFieldMarginHeader",
    labelDefault: "页眉边距（cm）",
    type: "number",
  },
  {
    name: "margin_footer",
    labelKey: "office.editFieldMarginFooter",
    labelDefault: "页脚边距（cm）",
    type: "number",
  },
  {
    name: "scale",
    labelKey: "office.editFieldScale",
    labelDefault: "缩放比例（10–400%）",
    type: "number",
  },
  {
    name: "fit_to_width",
    labelKey: "office.editFieldFitToWidth",
    labelDefault: "适配页宽（页数）",
    type: "number",
  },
  {
    name: "fit_to_height",
    labelKey: "office.editFieldFitToHeight",
    labelDefault: "适配页高（页数）",
    type: "number",
  },
  {
    name: "header",
    labelKey: "office.editFieldSheetHeader",
    labelDefault: "页眉（可选）",
  },
  {
    name: "footer",
    labelKey: "office.editFieldSheetFooter",
    labelDefault: "页脚（可选）",
  },
  {
    name: "print_gridlines",
    labelKey: "office.editFieldPrintGridlines",
    labelDefault: "打印网格线",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "center_horizontally",
    labelKey: "office.editFieldCenterHorizontally",
    labelDefault: "水平居中",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
  {
    name: "center_vertically",
    labelKey: "office.editFieldCenterVertically",
    labelDefault: "垂直居中",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
];

const DATA_VALIDATION_FIELDS: FieldDef[] = [
  SHEET_FIELD,
  RANGE_FIELD,
  {
    name: "values",
    labelKey: "office.editFieldValidationValues",
    labelDefault: "选项（逗号分隔，或 =公式引用）",
    type: "list",
  },
  {
    name: "allow_blank",
    labelKey: "office.editFieldAllowBlank",
    labelDefault: "允许空白",
    type: "boolean",
    options: BOOL_OPTIONS,
  },
];

const SLIDE_TRANSITION_FIELDS: FieldDef[] = [
  SLIDE_FIELD,
  {
    name: "type",
    labelKey: "office.editFieldTransitionType",
    labelDefault: "切换效果",
    type: "select",
    prop: false,
    defaultValue: "fade",
    options: selectOptions([
      ["fade", "淡出"],
      ["push", "推入"],
      ["wipe", "擦除"],
      ["none", "无（清除）"],
    ]),
  },
  {
    name: "speed",
    labelKey: "office.editFieldTransitionSpeed",
    labelDefault: "切换速度",
    type: "select",
    options: selectOptions([
      ["", "默认"],
      ["slow", "慢"],
      ["med", "中"],
      ["fast", "快"],
    ]),
  },
  {
    name: "direction",
    labelKey: "office.editFieldTransitionDirection",
    labelDefault: "切换方向（push/wipe）",
    type: "select",
    options: selectOptions([
      ["", "默认"],
      ["left", "向左"],
      ["right", "向右"],
      ["up", "向上"],
      ["down", "向下"],
    ]),
  },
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
    key: "dataValidation",
    labelKey: "office.editActDataValidation",
    labelDefault: "下拉列表数据验证",
    fields: DATA_VALIDATION_FIELDS,
    build: (values) => {
      const collected = collectProps(DATA_VALIDATION_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      if (!str(values, "range")) return { error: "请填写单元格区域" };
      const rawValues = collected.props.values;
      if (!Array.isArray(rawValues) || rawValues.length === 0) {
        return { error: "请填写至少一个选项" };
      }
      if (
        rawValues.length === 1 &&
        typeof rawValues[0] === "string" &&
        rawValues[0].startsWith("=")
      ) {
        collected.props.values = rawValues[0];
      }
      return { input: { op: "set_data_validation", props: collected.props } };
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
  {
    key: "sheetTabColor",
    labelKey: "office.editActSheetTabColor",
    labelDefault: "工作表标签颜色",
    fields: [
      {
        name: "sheet",
        labelKey: "office.editFieldSheet",
        labelDefault: "工作表（留空为当前表）",
        prop: false,
        defaultValue: (ctx) => ctx.sheet,
      },
      {
        name: "color",
        labelKey: "office.editFieldTabColor",
        labelDefault: "标签颜色（#RRGGBB 或 none）",
        prop: false,
        placeholder: "#RRGGBB 或 none",
      },
    ],
    build: (values) => {
      const color = str(values, "color");
      if (!color) return { error: "请填写标签颜色（#RRGGBB 或 none）" };
      return {
        input: {
          op: "set_sheet_tab_color",
          props: compact({ sheet: str(values, "sheet"), color }),
        },
      };
    },
  },
  {
    key: "sheetVisibility",
    labelKey: "office.editActSheetVisibility",
    labelDefault: "隐藏/显示工作表",
    fields: [
      {
        name: "sheet",
        labelKey: "office.editFieldSheet",
        labelDefault: "工作表（留空为当前表）",
        prop: false,
        defaultValue: (ctx) => ctx.sheet,
      },
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "hide",
        options: selectOptions([
          ["hide", "隐藏"],
          ["show", "显示"],
        ]),
      },
    ],
    build: (values) => {
      const mode = str(values, "mode") || "hide";
      return {
        input: {
          op: "set_sheet_visibility",
          props: compact({
            sheet: str(values, "sheet"),
            hidden: mode !== "show",
          }),
        },
      };
    },
  },
  {
    key: "sheetProtection",
    labelKey: "office.editActSheetProtection",
    labelDefault: "保护工作表",
    fields: [
      SHEET_FIELD,
      {
        name: "protected",
        labelKey: "office.editFieldSheetProtected",
        labelDefault: "工作表保护",
        type: "select",
        prop: false,
        defaultValue: "true",
        options: selectOptions([
          ["true", "保护工作表"],
          ["false", "取消保护"],
        ]),
      },
    ],
    build: (values) => ({
      input: {
        op: "set_sheet_protection",
        props: compact({
          sheet: str(values, "sheet"),
          protected: str(values, "protected") !== "false",
        }),
      },
    }),
  },
  {
    key: "sheetView",
    labelKey: "office.editActSheetView",
    labelDefault: "工作表视图",
    fields: SHEET_VIEW_FIELDS,
    build: (values) => {
      const collected = collectProps(SHEET_VIEW_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      if (
        collected.props.show_gridlines === undefined &&
        collected.props.zoom === undefined
      ) {
        return { error: "请至少填写显示网格线或缩放比例" };
      }
      return { input: { op: "set_sheet_view", props: collected.props } };
    },
  },
  {
    key: "sheetPageSetup",
    labelKey: "office.editActSheetPageSetup",
    labelDefault: "工作表页面设置",
    fields: SHEET_PAGE_SETUP_FIELDS,
    build: (values) => {
      const collected = collectProps(SHEET_PAGE_SETUP_FIELDS, values);
      if (!collected.ok) return { error: collected.error };
      const hasPageSetting = [
        "paper_size",
        "orientation",
        "margin_top",
        "margin_bottom",
        "margin_left",
        "margin_right",
        "margin_header",
        "margin_footer",
        "scale",
        "fit_to_width",
        "fit_to_height",
        "header",
        "footer",
        "print_gridlines",
        "center_horizontally",
        "center_vertically",
      ].some((key) => collected.props[key] !== undefined);
      if (!hasPageSetting) {
        return { error: "请至少填写一项页面设置" };
      }
      return { input: { op: "set_sheet_page_setup", props: collected.props } };
    },
  },
  REPLACE_TEXT_ACTION,
  FILL_TEMPLATE_ACTION,
];

const PPTX_ACTIONS: ActionDef[] = [
  REPLACE_TEXT_ACTION,
  {
    key: "shapeAdd",
    labelKey: "office.editActShapeAdd",
    labelDefault: "插入形状",
    fields: [
      SLIDE_FIELD,
      {
        name: "preset",
        labelKey: "office.editFieldShapePreset",
        labelDefault: "形状类型",
        type: "select",
        prop: false,
        defaultValue: "rect",
        options: selectOptions([
          ["rect", "矩形"],
          ["roundRect", "圆角矩形"],
          ["ellipse", "椭圆"],
          ["triangle", "三角形"],
          ["diamond", "菱形"],
          ["rightArrow", "右箭头"],
          ["leftArrow", "左箭头"],
          ["upArrow", "上箭头"],
          ["downArrow", "下箭头"],
          ["plus", "加号"],
          ["star5", "五角星"],
          ["heart", "心形"],
          ["cloud", "云朵"],
        ]),
      },
      {
        name: "text",
        labelKey: "office.editFieldShapeText",
        labelDefault: "形状文本（可选）",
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
      {
        name: "fill_color",
        labelKey: "office.editFieldFillColor",
        labelDefault: "填充色",
        prop: false,
        placeholder: "#RRGGBB 或 none",
      },
      {
        name: "line_color",
        labelKey: "office.editFieldLineColor",
        labelDefault: "轮廓颜色",
        prop: false,
        placeholder: "#RRGGBB 或 none",
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const slideNum = Number(slide);
      if (!Number.isInteger(slideNum) || slideNum < 1) {
        return { error: "幻灯片页码必须是正整数" };
      }
      const preset = str(values, "preset") || "rect";
      const text = values.text ?? "";
      return {
        input: {
          op: "shape_add",
          props: compact({
            slide: slideNum,
            preset,
            text: text.trim() ? text : undefined,
            x: lengthValue(values.x ?? ""),
            y: lengthValue(values.y ?? ""),
            width: lengthValue(values.width ?? ""),
            height: lengthValue(values.height ?? ""),
            fill_color: str(values, "fill_color") || undefined,
            line_color: str(values, "line_color") || undefined,
          }),
        },
      };
    },
  },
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
    key: "shapeDuplicate",
    labelKey: "office.editActShapeDuplicate",
    labelDefault: "复制形状",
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
      const slideNum = Number(slide);
      const shapeNum = Number(shape);
      if (
        !Number.isInteger(slideNum) ||
        slideNum < 1 ||
        !Number.isInteger(shapeNum) ||
        shapeNum < 1
      ) {
        return { error: "幻灯片与形状序号必须是正整数" };
      }
      return {
        input: {
          op: "shape_duplicate",
          props: { slide: slideNum, shape: shapeNum },
        },
      };
    },
  },
  {
    key: "shapeOrder",
    labelKey: "office.editActShapeOrder",
    labelDefault: "调整形状叠放顺序",
    fields: [
      SLIDE_FIELD,
      {
        name: "shape",
        labelKey: "office.editFieldShape",
        labelDefault: "形状序号（1-based）",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "direction",
        labelKey: "office.editFieldShapeOrderDirection",
        labelDefault: "调整方向",
        type: "select",
        prop: false,
        defaultValue: "front",
        options: selectOptions([
          ["front", "置于顶层"],
          ["back", "置于底层"],
          ["forward", "上移一层"],
          ["backward", "下移一层"],
        ]),
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const shape = str(values, "shape") || "1";
      const slideNum = Number(slide);
      const shapeNum = Number(shape);
      if (
        !Number.isInteger(slideNum) ||
        slideNum < 1 ||
        !Number.isInteger(shapeNum) ||
        shapeNum < 1
      ) {
        return { error: "幻灯片与形状序号必须是正整数" };
      }
      const direction = str(values, "direction") || "front";
      return {
        input: {
          op: "shape_order",
          props: { slide: slideNum, shape: shapeNum, direction },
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
  {
    key: "slideHidden",
    labelKey: "office.editActSlideHidden",
    labelDefault: "隐藏/显示幻灯片",
    fields: [
      SLIDE_FIELD,
      {
        name: "mode",
        labelKey: "office.editFieldMode",
        labelDefault: "操作",
        type: "select",
        prop: false,
        defaultValue: "hide",
        options: selectOptions([
          ["hide", "隐藏"],
          ["show", "显示"],
        ]),
      },
    ],
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const mode = str(values, "mode") || "hide";
      return {
        input: {
          op: "slide_hidden",
          props: { index: Number(slide), hidden: mode !== "show" },
        },
      };
    },
  },
  {
    key: "slideTransition",
    labelKey: "office.editActSlideTransition",
    labelDefault: "幻灯片切换",
    fields: SLIDE_TRANSITION_FIELDS,
    build: (values) => {
      const slide = str(values, "slide");
      if (!slide) return { error: "请填写幻灯片页码" };
      const index = Number(slide);
      if (!Number.isInteger(index) || index < 1) {
        return { error: "幻灯片页码必须是正整数" };
      }
      const type = str(values, "type") || "fade";
      const props: Record<string, unknown> = { index, type };
      const speed = str(values, "speed");
      if (speed) props.speed = speed;
      const direction = str(values, "direction");
      if (direction) props.direction = direction;
      return { input: { op: "slide_transition", props } };
    },
  },
  FILL_TEMPLATE_ACTION,
];

export function actionsForFile(fileName: string): ActionDef[] {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "docx") return DOCX_ACTIONS;
  if (ext === "xlsx") return XLSX_ACTIONS;
  if (ext === "pptx") return PPTX_ACTIONS;
  return [];
}
