/**
 * DOCX 编辑工具栏动作定义。
 * 自 officeEditToolbarActions.ts 拆出（保持 <2000 行门禁）。
 */
import {
  BOOL_OPTIONS,
  selectOptions,
  str,
  compact,
  parseJsonArray,
  parseStringList,
  collectProps,
  FONT_FIELDS,
  PAGE_SETUP_FIELDS,
  FILL_TEMPLATE_ACTION,
  REPLACE_TEXT_ACTION,
} from "./officeEditToolbarActionsShared";
import type {
  ActionDef,
  FieldDef,
} from "./officeEditToolbarActionsShared";

const PARAGRAPH_INDEX_FIELD: FieldDef = {
  name: "paragraph",
  labelKey: "office.editFieldParagraph",
  labelDefault: "段落序号（1-based）",
  prop: false,
  defaultValue: (ctx) => ctx.paragraph,
};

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

export const DOCX_ACTIONS: ActionDef[] = [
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
