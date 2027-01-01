import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';

/** PDFTool 叠加对象更新/删除与样式参数 schema（提取以控制 PDFTool 文件行数）。 */
export const PDF_OVERLAY_SCHEMA_PARAMS: ToolParam[] = [
  {
    name: 'target_revision',
    type: 'number',
    description:
      'For action=list_overlays/update_overlay/delete_overlay: overlay operation revision to inspect (list_overlays returns it) or update/delete (in active PDF shared draft session)',
    required: false,
  },
  {
    name: 'font_path',
    type: 'string',
    description:
      'For overlay actions: custom TTF/OTF font path inside allowed workspace/output directories',
    required: false,
  },
  {
    name: 'bold',
    type: 'boolean',
    description: 'For text_overlay/stamp/annotation/update_overlay: bold text',
    required: false,
  },
  {
    name: 'border_width',
    type: 'number',
    description: 'For stamp/update_overlay: stamp border width in pt (0-50)',
    required: false,
  },
  {
    name: 'border_color',
    type: 'string',
    description: 'For stamp/update_overlay: stamp border color #RRGGBB',
    required: false,
  },
  {
    name: 'fill_color',
    type: 'string',
    description: 'For stamp/update_overlay: stamp fill color #RRGGBB',
    required: false,
  },
  {
    name: 'border_radius',
    type: 'number',
    description: 'For stamp/update_overlay: stamp corner radius in pt',
    required: false,
  },
  {
    name: 'border_style',
    type: 'string',
    description: 'For stamp/update_overlay: border style',
    required: false,
    enum: ['solid', 'dashed', 'dotted'],
  },
  {
    name: 'text_align',
    type: 'string',
    description: 'For stamp/update_overlay: stamp text alignment',
    required: false,
    enum: ['left', 'center', 'right'],
  },
  {
    name: 'text_shadow',
    type: 'boolean',
    description:
      'For text_overlay/stamp/annotation/update_overlay: enable text shadow',
    required: false,
  },
  {
    name: 'text_shadow_color',
    type: 'string',
    description: 'For overlay actions: text shadow color #RRGGBB',
    required: false,
  },
  {
    name: 'text_shadow_offset',
    type: 'number',
    description: 'For overlay actions: text shadow offset in pt (0-100)',
    required: false,
  },
  {
    name: 'text_shadow_angle',
    type: 'number',
    description: 'For overlay actions: text shadow angle in degrees (0-360)',
    required: false,
  },
  {
    name: 'text_stroke',
    type: 'boolean',
    description:
      'For text_overlay/stamp/annotation/update_overlay: enable text stroke',
    required: false,
  },
  {
    name: 'text_stroke_color',
    type: 'string',
    description: 'For overlay actions: text stroke color #RRGGBB',
    required: false,
  },
  {
    name: 'text_stroke_width',
    type: 'number',
    description: 'For overlay actions: text stroke width in pt (0.1-10)',
    required: false,
  },
  {
    name: 'gradient_start_color',
    type: 'string',
    description:
      'For overlay actions: text horizontal gradient start color #RRGGBB',
    required: false,
  },
  {
    name: 'gradient_end_color',
    type: 'string',
    description:
      'For overlay actions: text horizontal gradient end color #RRGGBB',
    required: false,
  },
];
