/**
 * XLSX 编辑工具栏动作定义。
 * 自 officeEditToolbarActions.ts 拆出（保持 <2000 行门禁）。
 */
import {
  BOOL_OPTIONS,
  selectOptions,
  str,
  compact,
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

function columnValue(raw: string): string | number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  return /^\d+$/.test(text) ? Number(text) : text;
}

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

export const XLSX_ACTIONS: ActionDef[] = [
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
