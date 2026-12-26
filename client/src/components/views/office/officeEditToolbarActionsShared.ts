/**
 * Office 编辑工具栏动作的共享类型、辅助函数与跨家族字段定义。
 * 自 officeEditToolbarActions.ts 拆出（保持 <2000 行门禁）。
 */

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

export const BOOL_OPTIONS: Array<{ value: string; labelDefault: string }> = [
  { value: "", labelDefault: "保持不变" },
  { value: "true", labelDefault: "是" },
  { value: "false", labelDefault: "否" },
];

export function selectOptions(
  values: Array<[string, string]>,
): Array<{ value: string; labelDefault: string }> {
  return values.map(([value, labelDefault]) => ({ value, labelDefault }));
}

export function str(values: Record<string, string>, key: string): string {
  return (values[key] ?? "").trim();
}

export function compact(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === "") continue;
    out[key] = value;
  }
  return out;
}

export function parseJsonArray(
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

export function parseStringList(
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

export function collectProps(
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

export const FONT_FIELDS: FieldDef[] = [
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

export const PAGE_SETUP_FIELDS: FieldDef[] = [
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

export const FILL_TEMPLATE_ACTION: ActionDef = {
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

export const REPLACE_TEXT_ACTION: ActionDef = {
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
