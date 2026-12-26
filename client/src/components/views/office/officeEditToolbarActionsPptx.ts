/**
 * PPTX 编辑工具栏动作定义。
 * 自 officeEditToolbarActions.ts 拆出（保持 <2000 行门禁）。
 */
import {
  BOOL_OPTIONS,
  selectOptions,
  str,
  compact,
  parseStringList,
  collectProps,
  FONT_FIELDS,
  FILL_TEMPLATE_ACTION,
  REPLACE_TEXT_ACTION,
} from "./officeEditToolbarActionsShared";
import type {
  ActionDef,
  FieldDef,
} from "./officeEditToolbarActionsShared";

function lengthValue(raw: string): string | number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

const SLIDE_FIELD: FieldDef = {
  name: "slide",
  labelKey: "office.editFieldSlide",
  labelDefault: "幻灯片页码（1-based）",
  prop: false,
  defaultValue: (ctx) => ctx.slide,
};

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

export const PPTX_ACTIONS: ActionDef[] = [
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
