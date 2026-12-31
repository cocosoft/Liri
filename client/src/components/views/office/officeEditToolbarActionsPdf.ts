/**
 * PDF 编辑工具栏动作定义（Phase 2）。
 * 通过同一 EditSession 草稿操作协议提交 action 风格的 PDF 结构化操作。
 */
import {
  selectOptions,
  str,
  type ActionDef,
  type FieldDef,
} from "./officeEditToolbarActionsShared";

function numberOrUndefined(raw: string): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

const PAGES_FIELD: FieldDef = {
  name: "pages",
  labelKey: "office.editFieldPdfPages",
  labelDefault: "页码范围（如 all / 1-3 / 1,3）",
  prop: false,
  defaultValue: "all",
};

const WATERMARK_FIELDS: FieldDef[] = [
  {
    name: "text",
    labelKey: "office.editFieldPdfText",
    labelDefault: "水印文本",
    prop: false,
  },
  PAGES_FIELD,
  {
    name: "font_size",
    labelKey: "office.editFieldFontSize",
    labelDefault: "字号（磅）",
    type: "number",
    prop: false,
    defaultValue: "48",
  },
  {
    name: "opacity",
    labelKey: "office.editFieldPdfOpacity",
    labelDefault: "透明度（0-1）",
    type: "number",
    prop: false,
    defaultValue: "0.15",
  },
  {
    name: "rotation",
    labelKey: "office.editFieldPdfRotation",
    labelDefault: "旋转角度（度）",
    type: "number",
    prop: false,
    defaultValue: "45",
  },
  {
    name: "color",
    labelKey: "office.editFieldColor",
    labelDefault: "颜色（#RRGGBB）",
    prop: false,
    defaultValue: "#808080",
  },
];

export const PDF_ACTIONS: ActionDef[] = [
  {
    key: "pdfRotate",
    labelKey: "office.editActPdfRotate",
    labelDefault: "旋转页面",
    fields: [
      PAGES_FIELD,
      {
        name: "rotation",
        labelKey: "office.editFieldPdfRotation",
        labelDefault: "旋转角度（度）",
        type: "select",
        prop: false,
        options: selectOptions([
          ["90", "90°"],
          ["180", "180°"],
          ["270", "270°"],
        ]),
      },
    ],
    build: (values) => ({
      input: {
        action: "rotate",
        pages: str(values, "pages") || "all",
        rotation: Number(str(values, "rotation") || "90"),
      },
    }),
  },
  {
    key: "pdfDeletePages",
    labelKey: "office.editActPdfDeletePages",
    labelDefault: "删除页面",
    fields: [
      {
        name: "pages",
        labelKey: "office.editFieldPdfPages",
        labelDefault: "页码范围（如 2 / 2-4 / 1,3）",
        prop: false,
      },
    ],
    build: (values) => {
      const pages = str(values, "pages");
      if (!pages) return { error: "请填写要删除的页码范围" };
      return { input: { action: "delete_pages", pages } };
    },
  },
  {
    key: "pdfReorder",
    labelKey: "office.editActPdfReorder",
    labelDefault: "重排页面",
    fields: [
      {
        name: "order",
        labelKey: "office.editFieldPdfOrder",
        labelDefault: "新顺序（全部页码，逗号分隔）",
        prop: false,
        placeholder: "3,1,2",
      },
    ],
    build: (values) => {
      const order = str(values, "order")
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => Number(item));
      if (order.length === 0 || order.some((n) => !Number.isInteger(n) || n < 1)) {
        return { error: "请填写完整的正整数页码顺序（如 3,1,2）" };
      }
      return { input: { action: "reorder", order } };
    },
  },
  {
    key: "pdfInsertBlank",
    labelKey: "office.editActPdfInsertBlank",
    labelDefault: "插入空白页",
    fields: [
      {
        name: "after_page",
        labelKey: "office.editFieldPdfAfterPage",
        labelDefault: "插入在该页之后（0=开头，留空=末尾）",
        type: "number",
        prop: false,
      },
      {
        name: "blank_count",
        labelKey: "office.editFieldPdfBlankCount",
        labelDefault: "插入张数",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
    ],
    build: (values) => {
      const input: Record<string, unknown> = {
        action: "insert_blank_page",
        blank_count: numberOrUndefined(str(values, "blank_count")) ?? 1,
      };
      const after = numberOrUndefined(str(values, "after_page"));
      if (after !== undefined) input.after_page = after;
      return { input };
    },
  },
  {
    key: "pdfDuplicate",
    labelKey: "office.editActPdfDuplicate",
    labelDefault: "复制页面",
    fields: [
      {
        name: "pages",
        labelKey: "office.editFieldPdfPages",
        labelDefault: "页码范围（如 1 / 1-2 / 1,3）",
        prop: false,
      },
      {
        name: "after_page",
        labelKey: "office.editFieldPdfDuplicateAfter",
        labelDefault: "复制到该页之后（留空=末尾）",
        type: "number",
        prop: false,
      },
    ],
    build: (values) => {
      const pages = str(values, "pages");
      if (!pages) return { error: "请填写要复制的页码范围" };
      const input: Record<string, unknown> = {
        action: "duplicate_pages",
        pages,
      };
      const after = numberOrUndefined(str(values, "after_page"));
      if (after !== undefined) input.after_page = after;
      return { input };
    },
  },
  {
    key: "pdfExtract",
    labelKey: "office.editActPdfExtract",
    labelDefault: "提取页面（仅保留所选页）",
    fields: [
      {
        name: "pages",
        labelKey: "office.editFieldPdfPages",
        labelDefault: "保留页码范围（如 1 / 1-2 / 1,3）",
        prop: false,
      },
    ],
    build: (values) => {
      const pages = str(values, "pages");
      if (!pages) return { error: "请填写要保留的页码范围" };
      return { input: { action: "extract_pages", pages } };
    },
  },
  {
    key: "pdfInsertPages",
    labelKey: "office.editActPdfInsertPages",
    labelDefault: "插入外部页面",
    fields: [
      {
        name: "source_filepath",
        labelKey: "office.editFieldPdfSourceFile",
        labelDefault: "源 PDF 文件路径（输出目录内）",
        prop: false,
      },
      {
        name: "pages",
        labelKey: "office.editFieldPdfSourcePages",
        labelDefault: "源页码（如 all / 1-2 / 1,3）",
        prop: false,
        defaultValue: "all",
      },
      {
        name: "after_page",
        labelKey: "office.editFieldPdfAfterPage",
        labelDefault: "插入在该页之后（0=开头，留空=末尾）",
        type: "number",
        prop: false,
      },
    ],
    build: (values) => {
      const sourceFilepath = str(values, "source_filepath");
      if (!sourceFilepath) return { error: "请填写源 PDF 文件路径" };
      const input: Record<string, unknown> = {
        action: "insert_pages",
        source_filepath: sourceFilepath,
        pages: str(values, "pages") || "all",
      };
      const after = numberOrUndefined(str(values, "after_page"));
      if (after !== undefined) input.after_page = after;
      return { input };
    },
  },
  {
    key: "pdfMergeInto",
    labelKey: "office.editActPdfMergeInto",
    labelDefault: "合并其他 PDF",
    fields: [
      {
        name: "source_filepaths",
        labelKey: "office.editFieldPdfMergeFiles",
        labelDefault: "其他 PDF 路径（每行一个，输出目录内）",
        type: "textarea",
        prop: false,
        placeholder: "C:\\\\path\\\\output\\\\appendix.pdf",
      },
    ],
    build: (values) => {
      const sourceFilepaths = str(values, "source_filepaths")
        .split(/[\n,，;；]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (sourceFilepaths.length === 0) {
        return { error: "请至少填写一个要合并的 PDF 路径" };
      }
      return {
        input: { action: "merge", source_filepaths: sourceFilepaths },
      };
    },
  },
  {
    key: "pdfCrop",
    labelKey: "office.editActPdfCrop",
    labelDefault: "裁剪页面",
    fields: [
      PAGES_FIELD,
      {
        name: "top",
        labelKey: "office.editFieldPdfCropTop",
        labelDefault: "上边距（pt）",
        type: "number",
        prop: false,
        defaultValue: "0",
      },
      {
        name: "bottom",
        labelKey: "office.editFieldPdfCropBottom",
        labelDefault: "下边距（pt）",
        type: "number",
        prop: false,
        defaultValue: "0",
      },
      {
        name: "left",
        labelKey: "office.editFieldPdfCropLeft",
        labelDefault: "左边距（pt）",
        type: "number",
        prop: false,
        defaultValue: "0",
      },
      {
        name: "right",
        labelKey: "office.editFieldPdfCropRight",
        labelDefault: "右边距（pt）",
        type: "number",
        prop: false,
        defaultValue: "0",
      },
    ],
    build: (values) => {
      const edges = {
        top: numberOrUndefined(str(values, "top")) ?? 0,
        bottom: numberOrUndefined(str(values, "bottom")) ?? 0,
        left: numberOrUndefined(str(values, "left")) ?? 0,
        right: numberOrUndefined(str(values, "right")) ?? 0,
      };
      if (edges.top + edges.bottom + edges.left + edges.right <= 0) {
        return { error: "裁剪至少需要一个大于 0 的边距" };
      }
      return {
        input: {
          action: "crop",
          pages: str(values, "pages") || "all",
          ...edges,
        },
      };
    },
  },
  {
    key: "pdfWatermark",
    labelKey: "office.editActPdfWatermark",
    labelDefault: "添加水印",
    fields: WATERMARK_FIELDS,
    build: (values) => {
      const text = str(values, "text");
      if (!text) return { error: "请填写水印文本" };
      const input: Record<string, unknown> = {
        action: "watermark",
        text,
        pages: str(values, "pages") || "all",
      };
      const fontSize = numberOrUndefined(str(values, "font_size"));
      if (fontSize !== undefined) input.font_size = fontSize;
      const opacity = numberOrUndefined(str(values, "opacity"));
      if (opacity !== undefined) input.opacity = opacity;
      const rotation = numberOrUndefined(str(values, "rotation"));
      if (rotation !== undefined) input.rotation = rotation;
      const color = str(values, "color");
      if (color) input.color = color;
      return { input };
    },
  },
  {
    key: "pdfPageNumbers",
    labelKey: "office.editActPdfPageNumbers",
    labelDefault: "添加页码",
    fields: [
      {
        name: "format",
        labelKey: "office.editFieldPdfPageNumberFormat",
        labelDefault: "页码格式（{page}/{total}）",
        prop: false,
        defaultValue: "{page} / {total}",
      },
      {
        name: "position",
        labelKey: "office.editFieldPdfPosition",
        labelDefault: "位置",
        type: "select",
        prop: false,
        options: selectOptions([
          ["bottom-center", "底部居中"],
          ["bottom-right", "底部右侧"],
          ["bottom-left", "底部左侧"],
          ["top-center", "顶部居中"],
          ["top-right", "顶部右侧"],
          ["top-left", "顶部左侧"],
        ]),
      },
      PAGES_FIELD,
      {
        name: "margin",
        labelKey: "office.editFieldPdfMargin",
        labelDefault: "页边距（pt）",
        type: "number",
        prop: false,
        defaultValue: "24",
      },
      {
        name: "start_number",
        labelKey: "office.editFieldPdfStartNumber",
        labelDefault: "起始编号",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
    ],
    build: (values) => {
      const input: Record<string, unknown> = {
        action: "page_numbers",
        pages: str(values, "pages") || "all",
        page_number_format: str(values, "format") || "{page} / {total}",
        position: str(values, "position") || "bottom-center",
      };
      const margin = numberOrUndefined(str(values, "margin"));
      if (margin !== undefined) input.margin = margin;
      const start = numberOrUndefined(str(values, "start_number"));
      if (start !== undefined) input.start_number = start;
      return { input };
    },
  },
  {
    key: "pdfImageOverlay",
    labelKey: "office.editActPdfImageOverlay",
    labelDefault: "叠加图片",
    fields: [
      {
        name: "image_path",
        labelKey: "office.editFieldPdfImagePath",
        labelDefault: "图片路径（PNG/JPEG）",
        prop: false,
      },
      {
        name: "page",
        labelKey: "office.editFieldPdfPage",
        labelDefault: "页码（1-based）",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "x",
        labelKey: "office.editFieldX",
        labelDefault: "X 坐标（pt）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "y",
        labelKey: "office.editFieldY",
        labelDefault: "Y 坐标（pt，左下角原点）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "width",
        labelKey: "office.editFieldWidth",
        labelDefault: "宽度（pt，可空）",
        type: "number",
        prop: false,
      },
      {
        name: "height",
        labelKey: "office.editFieldHeight",
        labelDefault: "高度（pt，可空）",
        type: "number",
        prop: false,
      },
      {
        name: "opacity",
        labelKey: "office.editFieldPdfOpacity",
        labelDefault: "透明度（0-1）",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
    ],
    build: (values) => {
      const imagePath = str(values, "image_path");
      if (!imagePath) return { error: "请填写图片路径" };
      const input: Record<string, unknown> = {
        action: "image_overlay",
        image_path: imagePath,
        page: numberOrUndefined(str(values, "page")) ?? 1,
        x: numberOrUndefined(str(values, "x")) ?? 72,
        y: numberOrUndefined(str(values, "y")) ?? 72,
        opacity: numberOrUndefined(str(values, "opacity")) ?? 1,
      };
      const width = numberOrUndefined(str(values, "width"));
      if (width !== undefined) input.width = width;
      const height = numberOrUndefined(str(values, "height"));
      if (height !== undefined) input.height = height;
      return { input };
    },
  },
  {
    key: "pdfFillForm",
    labelKey: "office.editActPdfFillForm",
    labelDefault: "填写表单字段",
    fields: [
      {
        name: "fields",
        labelKey: "office.editFieldPdfFormFields",
        labelDefault: "字段值（JSON 对象）",
        type: "json",
        prop: false,
        placeholder: '{"name": "张三"}',
      },
      {
        name: "flatten",
        labelKey: "office.editFieldPdfFlatten",
        labelDefault: "压平表单",
        type: "boolean",
        prop: false,
        defaultValue: "false",
      },
    ],
    build: (values) => {
      const raw = str(values, "fields");
      if (!raw) return { error: "请填写表单字段 JSON 对象" };
      let fields: unknown;
      try {
        fields = JSON.parse(raw) as unknown;
      } catch {
        return { error: "字段值不是合法 JSON" };
      }
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        return { error: "字段值必须是 JSON 对象" };
      }
      const input: Record<string, unknown> = {
        action: "fill_form",
        fields,
      };
      if (str(values, "flatten") === "true") input.flatten = true;
      return { input };
    },
  },
  {
    key: "pdfTextOverlay",
    labelKey: "office.editActPdfTextOverlay",
    labelDefault: "叠加文字",
    fields: [
      {
        name: "page",
        labelKey: "office.editFieldPdfPage",
        labelDefault: "页码（1-based）",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "text",
        labelKey: "office.editFieldPdfText",
        labelDefault: "文本内容",
        prop: false,
      },
      {
        name: "x",
        labelKey: "office.editFieldX",
        labelDefault: "X 坐标（pt）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "y",
        labelKey: "office.editFieldY",
        labelDefault: "Y 坐标（pt，左下角原点）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "font_size",
        labelKey: "office.editFieldFontSize",
        labelDefault: "字号（磅）",
        type: "number",
        prop: false,
        defaultValue: "14",
      },
      {
        name: "color",
        labelKey: "office.editFieldColor",
        labelDefault: "颜色（#RRGGBB）",
        prop: false,
        defaultValue: "#111111",
      },
    ],
    build: (values) => {
      const text = str(values, "text");
      if (!text) return { error: "请填写叠加文字" };
      const input: Record<string, unknown> = {
        action: "text_overlay",
        page: numberOrUndefined(str(values, "page")) ?? 1,
        text,
        x: numberOrUndefined(str(values, "x")) ?? 72,
        y: numberOrUndefined(str(values, "y")) ?? 72,
        font_size: numberOrUndefined(str(values, "font_size")) ?? 14,
      };
      const color = str(values, "color");
      if (color) input.color = color;
      return { input };
    },
  },
  {
    key: "pdfStamp",
    labelKey: "office.editActPdfStamp",
    labelDefault: "添加印章",
    fields: [
      {
        name: "text",
        labelKey: "office.editFieldPdfText",
        labelDefault: "印章文本",
        prop: false,
      },
      PAGES_FIELD,
      {
        name: "x",
        labelKey: "office.editFieldX",
        labelDefault: "X 坐标（pt）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "y",
        labelKey: "office.editFieldY",
        labelDefault: "Y 坐标（pt，左下角原点）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "font_size",
        labelKey: "office.editFieldFontSize",
        labelDefault: "字号（磅）",
        type: "number",
        prop: false,
        defaultValue: "18",
      },
      {
        name: "color",
        labelKey: "office.editFieldColor",
        labelDefault: "颜色（#RRGGBB）",
        prop: false,
        defaultValue: "#CC0000",
      },
      {
        name: "rotation",
        labelKey: "office.editFieldPdfRotation",
        labelDefault: "旋转角度（度）",
        type: "number",
        prop: false,
        defaultValue: "0",
      },
      {
        name: "opacity",
        labelKey: "office.editFieldPdfOpacity",
        labelDefault: "透明度（0-1）",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
    ],
    build: (values) => {
      const text = str(values, "text");
      if (!text) return { error: "请填写印章文本" };
      return {
        input: {
          action: "stamp",
          text,
          pages: str(values, "pages") || "all",
          x: numberOrUndefined(str(values, "x")) ?? 72,
          y: numberOrUndefined(str(values, "y")) ?? 72,
          font_size: numberOrUndefined(str(values, "font_size")) ?? 18,
          color: str(values, "color") || "#CC0000",
          rotation: numberOrUndefined(str(values, "rotation")) ?? 0,
          opacity: numberOrUndefined(str(values, "opacity")) ?? 1,
        },
      };
    },
  },
  {
    key: "pdfAnnotation",
    labelKey: "office.editActPdfAnnotation",
    labelDefault: "添加批注",
    fields: [
      {
        name: "annotation_type",
        labelKey: "office.editFieldPdfAnnotationType",
        labelDefault: "批注类型",
        type: "select",
        prop: false,
        options: selectOptions([
          ["highlight", "高亮矩形"],
          ["note", "便签批注"],
        ]),
      },
      {
        name: "page",
        labelKey: "office.editFieldPdfPage",
        labelDefault: "页码（1-based）",
        type: "number",
        prop: false,
        defaultValue: "1",
      },
      {
        name: "text",
        labelKey: "office.editFieldPdfAnnotationText",
        labelDefault: "便签文本（笔记时填写）",
        type: "textarea",
        prop: false,
      },
      {
        name: "x",
        labelKey: "office.editFieldX",
        labelDefault: "X 坐标（pt）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "y",
        labelKey: "office.editFieldY",
        labelDefault: "Y 坐标（pt，左下角原点）",
        type: "number",
        prop: false,
        defaultValue: "72",
      },
      {
        name: "width",
        labelKey: "office.editFieldWidth",
        labelDefault: "宽度（pt）",
        type: "number",
        prop: false,
        defaultValue: "200",
      },
      {
        name: "height",
        labelKey: "office.editFieldHeight",
        labelDefault: "高度（pt）",
        type: "number",
        prop: false,
        defaultValue: "20",
      },
      {
        name: "color",
        labelKey: "office.editFieldColor",
        labelDefault: "颜色（#RRGGBB）",
        prop: false,
        defaultValue: "#FFE066",
      },
      {
        name: "opacity",
        labelKey: "office.editFieldPdfOpacity",
        labelDefault: "透明度（0-1）",
        type: "number",
        prop: false,
        defaultValue: "0.35",
      },
    ],
    build: (values) => {
      const annotationType =
        str(values, "annotation_type") === "note" ? "note" : "highlight";
      const text = str(values, "text");
      if (annotationType === "note" && !text) {
        return { error: "请填写便签批注文本" };
      }
      const input: Record<string, unknown> = {
        action: "annotation",
        annotation_type: annotationType,
        page: numberOrUndefined(str(values, "page")) ?? 1,
        x: numberOrUndefined(str(values, "x")) ?? 72,
        y: numberOrUndefined(str(values, "y")) ?? 72,
        width: numberOrUndefined(str(values, "width")) ?? 200,
        height: numberOrUndefined(str(values, "height")) ?? 20,
        color: str(values, "color") || "#FFE066",
        opacity: numberOrUndefined(str(values, "opacity")) ?? 0.35,
      };
      if (text) input.text = text;
      return { input };
    },
  },
];
