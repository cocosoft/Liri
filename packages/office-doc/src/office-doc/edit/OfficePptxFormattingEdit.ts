/**
 * pptx 形状文本与外观格式（原生 OOXML，2026-12-25 六批 / 十六批扩展）：
 * - op=format_shape path=/slide[N]/shape[M]
 * - 文本：bold / italic / underline / strike / highlight_color / text_case / font_size / color / font_name / alignment；
 * - 外观：fill_color（#RGB/#RRGGBB 或 none）/ line_color（同）/ line_width（磅，需配合 line_color）/
 *   line_dash / text_anchor / text_wrap / text_direction / shape_name / alt_text /
 *   line_head_arrow / line_tail_arrow /
 *   shadow（布尔）/ shadow_color（#RGB/#RRGGBB）/
 *   fill_transparency / line_transparency（0–100 百分比）；
 * - 变换：x / y / width / height（位置尺寸）、rotation（度）/ flip_h / flip_v。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectChildTagRanges,
  resolvePptxSlidePath,
} from './NativeOfficeEdit';
import { removeChildTags, upsertChildInner } from './OfficeTextFormattingEdit';
import {
  getXmlAttr,
  removeXmlAttr,
  rewriteZipEntry,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export type OfficePptxFormattingOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

type PptxAlignment = 'l' | 'ctr' | 'r' | 'just';

interface PptxShapeFormatSpec {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontSizeHundredths?: number;
  color?: string;
  highlightHex?: string;
  highlightRemoved?: boolean;
  textCase?: 'none' | 'all' | 'small';
  fontName?: string;
  alignment?: PptxAlignment;
  fillColor?: string;
  fillRemoved?: boolean;
  lineColor?: string;
  lineRemoved?: boolean;
  lineWidthEmu?: number;
  offsetXEmu?: number;
  offsetYEmu?: number;
  widthEmu?: number;
  heightEmu?: number;
  rotationDegrees?: number;
  flipH?: boolean;
  flipV?: boolean;
  lineDash?: 'solid' | 'dot' | 'dash' | 'lgDash';
  textAnchor?: 'top' | 'middle' | 'bottom';
  shadow?: boolean;
  shadowColor?: string;
  fillTransparencyPercent?: number;
  lineTransparencyPercent?: number;
  textWrap?: 'square' | 'none';
  textDirection?: 'horizontal' | 'vertical' | 'vertical270';
  shapeName?: string;
  altText?: string;
  lineHeadArrow?: LineArrowType;
  lineTailArrow?: LineArrowType;
}

type LineArrowType =
  | 'none'
  | 'triangle'
  | 'stealth'
  | 'diamond'
  | 'oval'
  | 'arrow';

const A_RPR_ORDER = [
  'a:ln',
  'a:noFill',
  'a:solidFill',
  'a:gradFill',
  'a:blipFill',
  'a:pattFill',
  'a:grpFill',
  'a:effectLst',
  'a:highlight',
  'a:uLnTx',
  'a:uLn',
  'a:uFillTx',
  'a:uFill',
  'a:latin',
  'a:ea',
  'a:cs',
  'a:sym',
  'a:hlinkClick',
  'a:hlinkMouseOver',
  'a:rtl',
  'a:extLst',
];

const COMPETING_FILL_TAGS = [
  'a:noFill',
  'a:gradFill',
  'a:blipFill',
  'a:pattFill',
  'a:grpFill',
];

function parseHexColor(
  raw: unknown
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'color 必须是 #RRGGBB 或 #RGB 字符串' };
  }
  const text = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return {
      ok: true,
      value: text
        .split('')
        .map((ch) => ch + ch)
        .join('')
        .toUpperCase(),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(text)) {
    return { ok: true, value: text.toUpperCase() };
  }
  return {
    ok: false,
    reason: `color 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
  };
}

function parseAlignment(
  raw: unknown
):
  | { ok: true; value: PptxAlignment | undefined }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'alignment 必须是 left/center/right/justify 字符串',
    };
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'left') return { ok: true, value: 'l' };
  if (lowered === 'center') return { ok: true, value: 'ctr' };
  if (lowered === 'right') return { ok: true, value: 'r' };
  if (lowered === 'justify') return { ok: true, value: 'just' };
  return {
    ok: false,
    reason: `alignment 非法：${raw}（支持 left/center/right/justify）`,
  };
}

const PPTX_POSITION_EMU_PER_INCH = 914400;
const PPTX_POSITION_EMU_PER_CM = 360000;

export function parsePptxLengthEmu(
  raw: unknown,
  key: string,
  allowNegative: boolean
): { ok: true; value: number } | { ok: false; reason: string } {
  let inches = NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    inches = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const cm = /^(-?[0-9.]+)\s*cm$/i.exec(trimmed);
    const inch = /^(-?[0-9.]+)\s*in(?:ch(?:es)?)?$/i.exec(trimmed);
    if (cm) {
      const value = Number(cm[1]);
      if (Number.isFinite(value)) {
        const emu = Math.round(value * PPTX_POSITION_EMU_PER_CM);
        if ((!allowNegative && emu <= 0) || Math.abs(value) > 56) {
          return {
            ok: false,
            reason: `${key} 超出范围（需 ${allowNegative ? '-56–56' : '0.01–56'} 英寸，支持 cm/in）`,
          };
        }
        return { ok: true, value: emu };
      }
    } else if (inch) {
      inches = Number(inch[1]);
    } else if (/^-?[0-9.]+$/.test(trimmed)) {
      inches = Number(trimmed);
    }
  }
  if (!Number.isFinite(inches)) {
    return {
      ok: false,
      reason: `${key} 必须是数字英寸或 cm/in 字符串`,
    };
  }
  if ((!allowNegative && inches <= 0) || Math.abs(inches) > 56) {
    return {
      ok: false,
      reason: `${key} 超出范围（需 ${allowNegative ? '-56–56' : '0.01–56'} 英寸）`,
    };
  }
  return {
    ok: true,
    value: Math.round(inches * PPTX_POSITION_EMU_PER_INCH),
  };
}

function parseTransparencyPercent(
  raw: unknown,
  key: string
): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    return { ok: false, reason: `${key} 必须是 0–100 的数值（百分比）` };
  }
  return { ok: true, value };
}

function buildSolidFillXml(hex: string, transparencyPercent?: number): string {
  if (transparencyPercent === undefined || transparencyPercent === 0) {
    return `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;
  }
  const alpha = String(Math.round((100 - transparencyPercent) * 1000));
  return `<a:solidFill><a:srgbClr val="${hex}"><a:alpha val="${alpha}"/></a:srgbClr></a:solidFill>`;
}

function replaceSolidFillTransparency(
  container: string,
  transparencyPercent: number
): { ok: true; xml: string } | { ok: false; reason: string } {
  const range = findDirectChildTagRanges(container, 'a:solidFill')[0];
  if (!range) return { ok: false, reason: '缺少 solidFill' };
  const full = container.slice(range.start, range.end);
  const srgbOpen = /<a:srgbClr\b[^>]*>/.exec(full)?.[0];
  const hex = srgbOpen ? getXmlAttr(srgbOpen, 'val') : undefined;
  if (!hex || !/^[0-9A-Fa-f]{6}$/.test(hex)) {
    return { ok: false, reason: '缺少 srgbClr' };
  }
  return {
    ok: true,
    xml:
      container.slice(0, range.start) +
      buildSolidFillXml(hex.toUpperCase(), transparencyPercent) +
      container.slice(range.end),
  };
}

function parseFormatSpec(
  props: Record<string, unknown>
): { ok: true; spec: PptxShapeFormatSpec } | { ok: false; reason: string } {
  const spec: PptxShapeFormatSpec = {};
  let any = false;
  for (const key of ['bold', 'italic', 'underline', 'strike'] as const) {
    const value = props[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      return { ok: false, reason: `${key} 必须是布尔值` };
    }
    spec[key] = value;
    any = true;
  }
  const alignment = parseAlignment(props.alignment);
  if (!alignment.ok) return alignment;
  if (alignment.value !== undefined) {
    spec.alignment = alignment.value;
    any = true;
  }
  if (props.font_size !== undefined) {
    const raw = props.font_size;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    if (!Number.isFinite(value) || value < 1 || value > 400) {
      return { ok: false, reason: 'font_size 必须是 1–400 的数值（磅）' };
    }
    spec.fontSizeHundredths = Math.round(value * 100);
    any = true;
  }
  if (props.color !== undefined) {
    const parsed = parseHexColor(props.color);
    if (!parsed.ok) return parsed;
    spec.color = parsed.value;
    any = true;
  }
  if (props.highlight_color !== undefined) {
    if (typeof props.highlight_color !== 'string') {
      return {
        ok: false,
        reason: 'highlight_color 必须是 #RRGGBB/#RGB 或 none 字符串',
      };
    }
    if (props.highlight_color.trim().toLowerCase() === 'none') {
      spec.highlightRemoved = true;
      any = true;
    } else {
      const parsed = parseHexColor(props.highlight_color);
      if (!parsed.ok) {
        return {
          ok: false,
          reason: parsed.reason.replace('color', 'highlight_color'),
        };
      }
      spec.highlightHex = parsed.value;
      any = true;
    }
  }
  if (props.text_case !== undefined) {
    if (typeof props.text_case !== 'string') {
      return {
        ok: false,
        reason: 'text_case 必须是 none/all/small 字符串',
      };
    }
    const normalized = props.text_case.trim().toLowerCase();
    if (
      normalized !== 'none' &&
      normalized !== 'all' &&
      normalized !== 'small'
    ) {
      return {
        ok: false,
        reason: `text_case 非法：${props.text_case}（支持 none/all/small）`,
      };
    }
    spec.textCase = normalized;
    any = true;
  }
  if (props.font_name !== undefined) {
    if (typeof props.font_name !== 'string') {
      return { ok: false, reason: 'font_name 必须是非空字符串' };
    }
    const fontName = props.font_name.trim();
    if (fontName === '' || fontName.length > 200) {
      return {
        ok: false,
        reason: 'font_name 必须是非空字符串（不超过 200 字符）',
      };
    }
    spec.fontName = fontName;
    any = true;
  }
  const parseShapeColor = (
    raw: unknown,
    key: 'fill_color' | 'line_color'
  ):
    | { ok: true; removed: boolean; value?: string }
    | { ok: false; reason: string } => {
    if (raw === undefined) return { ok: true, removed: false };
    if (typeof raw !== 'string') {
      return { ok: false, reason: `${key} 必须是 #RGB/#RRGGBB 或 none 字符串` };
    }
    if (raw.trim().toLowerCase() === 'none') {
      return { ok: true, removed: true };
    }
    const parsed = parseHexColor(raw);
    if (!parsed.ok) return parsed;
    return { ok: true, removed: false, value: parsed.value };
  };
  const fill = parseShapeColor(props.fill_color, 'fill_color');
  if (!fill.ok) return fill;
  if (fill.removed) {
    spec.fillRemoved = true;
    any = true;
  } else if (fill.value !== undefined) {
    spec.fillColor = fill.value;
    any = true;
  }
  const line = parseShapeColor(props.line_color, 'line_color');
  if (!line.ok) return line;
  if (line.removed) {
    spec.lineRemoved = true;
    any = true;
  } else if (line.value !== undefined) {
    spec.lineColor = line.value;
    any = true;
  }
  if (props.line_width !== undefined) {
    const raw = props.line_width;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    if (!Number.isFinite(value) || value < 0.25 || value > 20) {
      return {
        ok: false,
        reason: 'line_width 必须是 0.25–20 的数值（磅）',
      };
    }
    if (spec.lineColor === undefined && spec.lineRemoved !== true) {
      return {
        ok: false,
        reason: 'line_width 需要同时提供 line_color（或 line_color=none）',
      };
    }
    spec.lineWidthEmu = Math.round(value * 12700);
    any = true;
  }
  const fillTransparency = parseTransparencyPercent(
    props.fill_transparency,
    'fill_transparency'
  );
  if (!fillTransparency.ok) return fillTransparency;
  if (fillTransparency.value !== undefined) {
    if (spec.fillRemoved === true) {
      return {
        ok: false,
        reason: 'fill_transparency 不能与 fill_color=none 同时使用',
      };
    }
    spec.fillTransparencyPercent = fillTransparency.value;
    any = true;
  }
  const lineTransparency = parseTransparencyPercent(
    props.line_transparency,
    'line_transparency'
  );
  if (!lineTransparency.ok) return lineTransparency;
  if (lineTransparency.value !== undefined) {
    if (spec.lineRemoved === true) {
      return {
        ok: false,
        reason: 'line_transparency 不能与 line_color=none 同时使用',
      };
    }
    spec.lineTransparencyPercent = lineTransparency.value;
    any = true;
  }
  if (props.x !== undefined) {
    const x = parsePptxLengthEmu(props.x, 'x', true);
    if (!x.ok) return x;
    spec.offsetXEmu = x.value;
    any = true;
  }
  if (props.y !== undefined) {
    const y = parsePptxLengthEmu(props.y, 'y', true);
    if (!y.ok) return y;
    spec.offsetYEmu = y.value;
    any = true;
  }
  if (props.width !== undefined) {
    const width = parsePptxLengthEmu(props.width, 'width', false);
    if (!width.ok) return width;
    spec.widthEmu = width.value;
    any = true;
  }
  if (props.height !== undefined) {
    const height = parsePptxLengthEmu(props.height, 'height', false);
    if (!height.ok) return height;
    spec.heightEmu = height.value;
    any = true;
  }
  if (props.rotation !== undefined) {
    const raw = props.rotation;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    if (!Number.isFinite(value) || value < -360 || value > 360) {
      return {
        ok: false,
        reason: 'rotation 必须是 -360–360 的数值（度）',
      };
    }
    spec.rotationDegrees = value;
    any = true;
  }
  for (const key of ['flip_h', 'flip_v'] as const) {
    const raw = props[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'boolean') {
      return { ok: false, reason: `${key} 必须是布尔值` };
    }
    if (key === 'flip_h') spec.flipH = raw;
    else spec.flipV = raw;
    any = true;
  }
  if (props.shadow !== undefined) {
    if (typeof props.shadow !== 'boolean') {
      return { ok: false, reason: 'shadow 必须是布尔值' };
    }
    spec.shadow = props.shadow;
    any = true;
  }
  if (props.shadow_color !== undefined) {
    if (typeof props.shadow_color !== 'string') {
      return {
        ok: false,
        reason: 'shadow_color 必须是 #RGB/#RRGGBB 字符串',
      };
    }
    const parsed = parseHexColor(props.shadow_color);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: `shadow_color 格式非法：${props.shadow_color}（需 #RRGGBB 或 #RGB）`,
      };
    }
    if (spec.shadow === false) {
      return {
        ok: false,
        reason: 'shadow_color 不能与 shadow=false 同时使用',
      };
    }
    spec.shadowColor = parsed.value;
    if (spec.shadow === undefined) spec.shadow = true;
    any = true;
  }
  if (props.line_dash !== undefined) {
    if (typeof props.line_dash !== 'string') {
      return {
        ok: false,
        reason: 'line_dash 必须是 solid/dot/dash/lgDash 字符串',
      };
    }
    const normalized = props.line_dash.trim();
    if (
      normalized !== 'solid' &&
      normalized !== 'dot' &&
      normalized !== 'dash' &&
      normalized !== 'lgDash'
    ) {
      return {
        ok: false,
        reason: `line_dash 非法：${props.line_dash}（支持 solid/dot/dash/lgDash）`,
      };
    }
    spec.lineDash = normalized;
    any = true;
  }
  if (props.text_wrap !== undefined) {
    if (typeof props.text_wrap !== 'string') {
      return { ok: false, reason: 'text_wrap 必须是 square/none 字符串' };
    }
    const normalized = props.text_wrap.trim().toLowerCase();
    if (normalized !== 'square' && normalized !== 'none') {
      return {
        ok: false,
        reason: `text_wrap 非法：${props.text_wrap}（支持 square/none）`,
      };
    }
    spec.textWrap = normalized;
    any = true;
  }
  if (props.shape_name !== undefined) {
    if (typeof props.shape_name !== 'string') {
      return { ok: false, reason: 'shape_name 必须是字符串' };
    }
    const name = props.shape_name.trim();
    if (name === '' || name.length > 200) {
      return {
        ok: false,
        reason: 'shape_name 必须是非空字符串（不超过 200 字符）',
      };
    }
    spec.shapeName = name;
    any = true;
  }
  if (props.alt_text !== undefined) {
    if (typeof props.alt_text !== 'string') {
      return { ok: false, reason: 'alt_text 必须是字符串' };
    }
    if (props.alt_text.length > 500) {
      return { ok: false, reason: 'alt_text 长度不能超过 500 字符' };
    }
    spec.altText = props.alt_text;
    any = true;
  }
  if (props.text_direction !== undefined) {
    if (typeof props.text_direction !== 'string') {
      return {
        ok: false,
        reason: 'text_direction 必须是 horizontal/vertical/vertical270 字符串',
      };
    }
    const normalized = props.text_direction.trim().toLowerCase();
    if (
      normalized !== 'horizontal' &&
      normalized !== 'vertical' &&
      normalized !== 'vertical270'
    ) {
      return {
        ok: false,
        reason: `text_direction 非法：${props.text_direction}（支持 horizontal/vertical/vertical270）`,
      };
    }
    spec.textDirection = normalized;
    any = true;
  }
  for (const key of ['line_head_arrow', 'line_tail_arrow'] as const) {
    if (props[key] === undefined) continue;
    if (typeof props[key] !== 'string') {
      return {
        ok: false,
        reason: `${key} 必须是 none/triangle/stealth/diamond/oval/arrow 字符串`,
      };
    }
    const normalized = (props[key] as string).trim().toLowerCase();
    if (
      normalized !== 'none' &&
      normalized !== 'triangle' &&
      normalized !== 'stealth' &&
      normalized !== 'diamond' &&
      normalized !== 'oval' &&
      normalized !== 'arrow'
    ) {
      return {
        ok: false,
        reason: `${key} 非法：${props[key]}（支持 none/triangle/stealth/diamond/oval/arrow）`,
      };
    }
    if (key === 'line_head_arrow') spec.lineHeadArrow = normalized;
    else spec.lineTailArrow = normalized;
    any = true;
  }
  if (props.text_anchor !== undefined) {
    if (typeof props.text_anchor !== 'string') {
      return {
        ok: false,
        reason: 'text_anchor 必须是 top/middle/bottom 字符串',
      };
    }
    const normalized = props.text_anchor.trim().toLowerCase();
    if (
      normalized !== 'top' &&
      normalized !== 'middle' &&
      normalized !== 'bottom'
    ) {
      return {
        ok: false,
        reason: `text_anchor 非法：${props.text_anchor}（支持 top/middle/bottom）`,
      };
    }
    spec.textAnchor = normalized;
    any = true;
  }
  if (!any) {
    return {
      ok: false,
      reason:
        'format_shape 至少需要提供 bold / italic / underline / strike / highlight_color / text_case / font_size / color / font_name / alignment / fill_color / line_color / line_width / line_dash / text_anchor / text_wrap / text_direction / shape_name / alt_text / line_head_arrow / line_tail_arrow / fill_transparency / line_transparency / x / y / width / height / rotation / flip_h / flip_v / shadow / shadow_color 之一',
    };
  }
  return { ok: true, spec };
}

function applyAlignmentToParagraphs(
  txBodyXml: string,
  algn: PptxAlignment
): string {
  const paraRe = /<a:p\b[^>]*\/>|<a:p\b[^>]*>[\s\S]*?<\/a:p>/g;
  return txBodyXml.replace(paraRe, (paraXml) => {
    const selfClosing = /^<a:p\b([^>]*?)\/\s*>$/.exec(paraXml);
    if (selfClosing) {
      const attrs = selfClosing[1]!.replace(/\/\s*$/, '');
      return `<a:p${attrs}><a:pPr algn="${algn}"/></a:p>`;
    }
    const open = /^<a:p\b[^>]*>/.exec(paraXml)?.[0];
    if (!open) return paraXml;
    const close = paraXml.lastIndexOf('</a:p>');
    if (close < 0) return paraXml;
    let inner = paraXml.slice(open.length, close);
    const existingPPr = /<a:pPr\b[^>]*\/?>/.exec(inner);
    if (existingPPr) {
      const updatedTag = setXmlAttr(existingPPr[0], 'algn', algn);
      inner =
        inner.slice(0, existingPPr.index) +
        updatedTag +
        inner.slice(existingPPr.index + existingPPr[0].length);
    } else {
      inner = `<a:pPr algn="${algn}"/>` + inner;
    }
    return open + inner + '</a:p>';
  });
}

function applyRunFormatting(runXml: string, spec: PptxShapeFormatSpec): string {
  const open = /^<a:r\b[^>]*>/.exec(runXml)?.[0];
  if (!open) return runXml;
  const close = runXml.lastIndexOf('</a:r>');
  if (close < 0) return runXml;
  const inner = runXml.slice(open.length, close);
  const rPrRe = /<a:rPr\b[^>]*\/>|<a:rPr\b[^>]*>[\s\S]*?<\/a:rPr>/;
  const existing = rPrRe.exec(inner);
  let rPrOpen = '<a:rPr>';
  let rPrInner = '';
  let rPrStart = -1;
  let rPrEnd = -1;
  if (existing) {
    const full = existing[0];
    const openTag = /^<a:rPr\b[^>]*>/.exec(full)?.[0] ?? '<a:rPr>';
    const selfClosing = /\/\s*>$/.test(openTag);
    rPrOpen = openTag;
    rPrInner = selfClosing
      ? ''
      : full.slice(openTag.length, full.lastIndexOf('</a:rPr>'));
    rPrStart = existing.index;
    rPrEnd = existing.index + full.length;
  }
  if (spec.bold !== undefined) {
    rPrOpen = spec.bold
      ? setXmlAttr(rPrOpen, 'b', '1')
      : removeXmlAttr(rPrOpen, 'b');
  }
  if (spec.italic !== undefined) {
    rPrOpen = spec.italic
      ? setXmlAttr(rPrOpen, 'i', '1')
      : removeXmlAttr(rPrOpen, 'i');
  }
  if (spec.underline !== undefined) {
    rPrOpen = spec.underline
      ? setXmlAttr(rPrOpen, 'u', 'sng')
      : removeXmlAttr(rPrOpen, 'u');
  }
  if (spec.strike !== undefined) {
    rPrOpen = spec.strike
      ? setXmlAttr(rPrOpen, 'strike', 'sng')
      : removeXmlAttr(rPrOpen, 'strike');
  }
  if (spec.textCase !== undefined) {
    rPrOpen =
      spec.textCase === 'none'
        ? removeXmlAttr(rPrOpen, 'cap')
        : setXmlAttr(rPrOpen, 'cap', spec.textCase);
  }
  if (spec.fontSizeHundredths !== undefined) {
    rPrOpen = setXmlAttr(rPrOpen, 'sz', String(spec.fontSizeHundredths));
  }
  if (spec.color !== undefined) {
    for (const tag of COMPETING_FILL_TAGS) {
      rPrInner = removeChildTags(rPrInner, tag);
    }
    rPrInner = upsertChildInner(
      rPrInner,
      'a:solidFill',
      `<a:solidFill><a:srgbClr val="${spec.color}"/></a:solidFill>`,
      A_RPR_ORDER
    );
  }
  if (spec.highlightRemoved) {
    rPrInner = removeChildTags(rPrInner, 'a:highlight');
  } else if (spec.highlightHex !== undefined) {
    rPrInner = upsertChildInner(
      rPrInner,
      'a:highlight',
      `<a:highlight><a:srgbClr val="${spec.highlightHex}"/></a:highlight>`,
      A_RPR_ORDER
    );
  }
  if (spec.fontName !== undefined) {
    const escaped = xmlEscape(spec.fontName);
    rPrInner = upsertChildInner(
      rPrInner,
      'a:latin',
      `<a:latin typeface="${escaped}"/>`,
      A_RPR_ORDER
    );
    rPrInner = upsertChildInner(
      rPrInner,
      'a:ea',
      `<a:ea typeface="${escaped}"/>`,
      A_RPR_ORDER
    );
  }
  let rebuiltRPr: string;
  if (rPrInner.trim() === '') {
    rebuiltRPr = /\/\s*>$/.test(rPrOpen)
      ? rPrOpen
      : rPrOpen.replace(/>$/, '/>');
  } else {
    const pairedOpen = /\/\s*>$/.test(rPrOpen)
      ? rPrOpen.replace(/\/\s*>$/, '>')
      : rPrOpen;
    rebuiltRPr = `${pairedOpen}${rPrInner}</a:rPr>`;
  }
  const newInner =
    rPrStart >= 0
      ? inner.slice(0, rPrStart) + rebuiltRPr + inner.slice(rPrEnd)
      : rebuiltRPr + inner;
  return open + newInner + runXml.slice(close);
}

const SHAPE_FILL_TAGS = [
  'a:noFill',
  'a:solidFill',
  'a:gradFill',
  'a:blipFill',
  'a:pattFill',
  'a:grpFill',
] as const;

function lineEndXml(tag: 'a:headEnd' | 'a:tailEnd', value: string): string {
  return value === 'none' ? '' : `<${tag} type="${value}" w="med" len="med"/>`;
}

function updateLineEnd(
  lnInner: string,
  tag: 'a:headEnd' | 'a:tailEnd',
  value: LineArrowType
): string {
  let next = removeDirectChildren(lnInner, [tag]);
  if (value === 'none') return next;
  const endXml = lineEndXml(tag, value);
  const extRange = findDirectChildTagRanges(next, 'a:extLst')[0];
  let insertAt = extRange ? extRange.start : next.length;
  if (tag === 'a:headEnd') {
    const tailRange = findDirectChildTagRanges(next, 'a:tailEnd')[0];
    if (tailRange && tailRange.start < insertAt) insertAt = tailRange.start;
  }
  next = next.slice(0, insertAt) + endXml + next.slice(insertAt);
  return next;
}

function removeDirectChildren(inner: string, tags: readonly string[]): string {
  let result = inner;
  for (const tag of tags) {
    const ranges = findDirectChildTagRanges(result, tag);
    for (let i = ranges.length - 1; i >= 0; i -= 1) {
      const range = ranges[i]!;
      result = result.slice(0, range.start) + result.slice(range.end);
    }
  }
  return result;
}

function insertBeforeDirect(
  inner: string,
  xml: string,
  tags: readonly string[]
): string {
  let insertAt = inner.length;
  for (const tag of tags) {
    const ranges = findDirectChildTagRanges(inner, tag);
    if (ranges.length > 0 && ranges[0]!.start < insertAt) {
      insertAt = ranges[0]!.start;
    }
  }
  return inner.slice(0, insertAt) + xml + inner.slice(insertAt);
}

function applyPptxShapeStyle(
  shapeXml: string,
  spec: PptxShapeFormatSpec
): { ok: true; xml: string } | { ok: false; reason: string } {
  const spPrPattern = /<p:spPr\b[^>]*\/>|<p:spPr\b[^>]*>[\s\S]*?<\/p:spPr>/;
  const match = spPrPattern.exec(shapeXml);
  if (!match) {
    return { ok: false, reason: '形状缺少 p:spPr 节点' };
  }
  const full = match[0];
  const open = /^<p:spPr\b[^>]*>/.exec(full)?.[0] ?? '<p:spPr>';
  const selfClosing = /\/\s*>$/.test(open);
  let inner = selfClosing
    ? ''
    : full.slice(open.length, full.lastIndexOf('</p:spPr>'));

  if (
    spec.fillColor !== undefined ||
    spec.fillRemoved === true ||
    spec.fillTransparencyPercent !== undefined
  ) {
    if (spec.fillColor === undefined && spec.fillRemoved !== true) {
      const updatedFill = replaceSolidFillTransparency(
        inner,
        spec.fillTransparencyPercent!
      );
      if (!updatedFill.ok) {
        return {
          ok: false,
          reason:
            '设置 fill_transparency 需要已有纯色填充或同时提供 fill_color',
        };
      }
      inner = updatedFill.xml;
    } else {
      inner = removeDirectChildren(inner, SHAPE_FILL_TAGS);
      const fillXml = spec.fillRemoved
        ? '<a:noFill/>'
        : buildSolidFillXml(spec.fillColor!, spec.fillTransparencyPercent);
      inner = insertBeforeDirect(inner, fillXml, [
        'a:ln',
        'a:effectLst',
        'a:effectDag',
        'a:scene3d',
        'a:sp3d',
        'a:extLst',
      ]);
    }
  }

  const hasLine =
    spec.lineColor !== undefined ||
    spec.lineRemoved === true ||
    spec.lineWidthEmu !== undefined ||
    spec.lineDash !== undefined ||
    spec.lineTransparencyPercent !== undefined ||
    spec.lineHeadArrow !== undefined ||
    spec.lineTailArrow !== undefined;
  if (hasLine) {
    const lnRange = findDirectChildTagRanges(inner, 'a:ln')[0];
    if (lnRange) {
      const lnFull = inner.slice(lnRange.start, lnRange.end);
      const lnOpenRaw = /^<a:ln\b[^>]*>/.exec(lnFull)?.[0] ?? '<a:ln>';
      const lnSelfClosing = /\/\s*>$/.test(lnOpenRaw);
      let lnInner = lnSelfClosing
        ? ''
        : lnFull.slice(lnOpenRaw.length, lnFull.lastIndexOf('</a:ln>'));
      let lnOpen = lnSelfClosing
        ? lnOpenRaw.replace(/\/\s*>$/, '>')
        : lnOpenRaw;
      if (spec.lineWidthEmu !== undefined) {
        lnOpen = setXmlAttr(lnOpen, 'w', String(spec.lineWidthEmu));
      }
      if (spec.lineRemoved || spec.lineColor !== undefined) {
        lnInner = removeDirectChildren(lnInner, SHAPE_FILL_TAGS);
        const lineFill = spec.lineRemoved
          ? '<a:noFill/>'
          : buildSolidFillXml(spec.lineColor!, spec.lineTransparencyPercent);
        lnInner = lineFill + lnInner;
      } else if (spec.lineTransparencyPercent !== undefined) {
        const updatedLineFill = replaceSolidFillTransparency(
          lnInner,
          spec.lineTransparencyPercent
        );
        if (!updatedLineFill.ok) {
          return {
            ok: false,
            reason:
              '设置 line_transparency 需要已有纯色轮廓或同时提供 line_color',
          };
        }
        lnInner = updatedLineFill.xml;
      }
      if (spec.lineDash !== undefined) {
        lnInner = removeDirectChildren(lnInner, ['a:prstDash']);
        const fillRange = SHAPE_FILL_TAGS.flatMap((tag) =>
          findDirectChildTagRanges(lnInner, tag)
        ).sort((a, b) => a.start - b.start)[0];
        const insertAt = fillRange ? fillRange.end : 0;
        const dashXml = `<a:prstDash val="${spec.lineDash}"/>`;
        lnInner =
          lnInner.slice(0, insertAt) + dashXml + lnInner.slice(insertAt);
      }
      if (spec.lineHeadArrow !== undefined) {
        lnInner = updateLineEnd(lnInner, 'a:headEnd', spec.lineHeadArrow);
      }
      if (spec.lineTailArrow !== undefined) {
        lnInner = updateLineEnd(lnInner, 'a:tailEnd', spec.lineTailArrow);
      }
      inner =
        inner.slice(0, lnRange.start) +
        `${lnOpen}${lnInner}</a:ln>` +
        inner.slice(lnRange.end);
    } else if (
      spec.lineTransparencyPercent !== undefined &&
      spec.lineColor === undefined &&
      spec.lineRemoved !== true
    ) {
      return {
        ok: false,
        reason: '设置 line_transparency 需要已有纯色轮廓或同时提供 line_color',
      };
    } else if (
      spec.lineRemoved ||
      spec.lineColor !== undefined ||
      spec.lineDash !== undefined ||
      spec.lineHeadArrow !== undefined ||
      spec.lineTailArrow !== undefined
    ) {
      const wAttr =
        spec.lineWidthEmu !== undefined ? ` w="${spec.lineWidthEmu}"` : '';
      const lineFill =
        spec.lineRemoved || spec.lineColor !== undefined
          ? spec.lineRemoved
            ? '<a:noFill/>'
            : buildSolidFillXml(spec.lineColor!, spec.lineTransparencyPercent)
          : '';
      const dashXml =
        spec.lineDash !== undefined
          ? `<a:prstDash val="${spec.lineDash}"/>`
          : '';
      const headXml = spec.lineHeadArrow
        ? lineEndXml('a:headEnd', spec.lineHeadArrow)
        : '';
      const tailXml = spec.lineTailArrow
        ? lineEndXml('a:tailEnd', spec.lineTailArrow)
        : '';
      if (
        lineFill !== '' ||
        dashXml !== '' ||
        headXml !== '' ||
        tailXml !== ''
      ) {
        const lnXml = `<a:ln${wAttr}>${lineFill}${dashXml}${headXml}${tailXml}</a:ln>`;
        inner = insertBeforeDirect(inner, lnXml, [
          'a:effectLst',
          'a:effectDag',
          'a:scene3d',
          'a:sp3d',
          'a:extLst',
        ]);
      }
    }
  }

  if (spec.shadow !== undefined || spec.shadowColor !== undefined) {
    inner = removeDirectChildren(inner, ['a:effectLst', 'a:effectDag']);
    if (spec.shadow !== false) {
      const shadowColor = spec.shadowColor ?? '000000';
      const effectXml =
        `<a:effectLst><a:outerShdw blurRad="40000" dist="30000" dir="2700000" algn="tl" rotWithShape="0">` +
        `<a:srgbClr val="${shadowColor}"><a:alpha val="40000"/></a:srgbClr>` +
        '</a:outerShdw></a:effectLst>';
      inner = insertBeforeDirect(inner, effectXml, [
        'a:scene3d',
        'a:sp3d',
        'a:extLst',
      ]);
    }
  }

  const hasTransform =
    spec.offsetXEmu !== undefined ||
    spec.offsetYEmu !== undefined ||
    spec.widthEmu !== undefined ||
    spec.heightEmu !== undefined ||
    spec.rotationDegrees !== undefined ||
    spec.flipH !== undefined ||
    spec.flipV !== undefined;
  if (hasTransform) {
    const xfrmRange = findDirectChildTagRanges(inner, 'a:xfrm')[0];
    if (!xfrmRange) {
      return { ok: false, reason: '形状缺少 a:xfrm 节点（无法设置位置/尺寸）' };
    }
    const xfrmFull = inner.slice(xfrmRange.start, xfrmRange.end);
    const xfrmOpenRaw = /^<a:xfrm\b[^>]*>/.exec(xfrmFull)?.[0] ?? '<a:xfrm>';
    const xfrmSelfClosing = /\/\s*>$/.test(xfrmOpenRaw);
    let xfrmInner = xfrmSelfClosing
      ? ''
      : xfrmFull.slice(xfrmOpenRaw.length, xfrmFull.lastIndexOf('</a:xfrm>'));
    let xfrmOpen = xfrmSelfClosing
      ? xfrmOpenRaw.replace(/\/\s*>$/, '>')
      : xfrmOpenRaw;
    if (spec.rotationDegrees !== undefined) {
      xfrmOpen = setXmlAttr(
        xfrmOpen,
        'rot',
        String(Math.round(spec.rotationDegrees * 60000))
      );
    }
    if (spec.flipH !== undefined) {
      xfrmOpen = spec.flipH
        ? setXmlAttr(xfrmOpen, 'flipH', '1')
        : removeXmlAttr(xfrmOpen, 'flipH');
    }
    if (spec.flipV !== undefined) {
      xfrmOpen = spec.flipV
        ? setXmlAttr(xfrmOpen, 'flipV', '1')
        : removeXmlAttr(xfrmOpen, 'flipV');
    }

    if (spec.offsetXEmu !== undefined || spec.offsetYEmu !== undefined) {
      const offRange = findDirectChildTagRanges(xfrmInner, 'a:off')[0];
      if (offRange) {
        let offTag = xfrmInner.slice(offRange.start, offRange.end);
        if (spec.offsetXEmu !== undefined) {
          offTag = setXmlAttr(offTag, 'x', String(spec.offsetXEmu));
        }
        if (spec.offsetYEmu !== undefined) {
          offTag = setXmlAttr(offTag, 'y', String(spec.offsetYEmu));
        }
        xfrmInner =
          xfrmInner.slice(0, offRange.start) +
          offTag +
          xfrmInner.slice(offRange.end);
      } else {
        const offX = spec.offsetXEmu ?? 0;
        const offY = spec.offsetYEmu ?? 0;
        xfrmInner = `<a:off x="${offX}" y="${offY}"/>` + xfrmInner;
      }
    }

    if (spec.widthEmu !== undefined || spec.heightEmu !== undefined) {
      const extRange = findDirectChildTagRanges(xfrmInner, 'a:ext')[0];
      if (extRange) {
        let extTag = xfrmInner.slice(extRange.start, extRange.end);
        if (spec.widthEmu !== undefined) {
          extTag = setXmlAttr(extTag, 'cx', String(spec.widthEmu));
        }
        if (spec.heightEmu !== undefined) {
          extTag = setXmlAttr(extTag, 'cy', String(spec.heightEmu));
        }
        xfrmInner =
          xfrmInner.slice(0, extRange.start) +
          extTag +
          xfrmInner.slice(extRange.end);
      } else {
        const width = spec.widthEmu ?? 0;
        const height = spec.heightEmu ?? 0;
        const offRange = findDirectChildTagRanges(xfrmInner, 'a:off')[0];
        const extXml = `<a:ext cx="${width}" cy="${height}"/>`;
        const insertAt = offRange ? offRange.end : 0;
        xfrmInner =
          xfrmInner.slice(0, insertAt) + extXml + xfrmInner.slice(insertAt);
      }
    }

    const rebuiltXfrm = `${xfrmOpen}${xfrmInner}</a:xfrm>`;
    inner =
      inner.slice(0, xfrmRange.start) +
      rebuiltXfrm +
      inner.slice(xfrmRange.end);
  }

  const newOpen = selfClosing ? open.replace(/\/\s*>$/, '>') : open;
  const rebuilt = `${newOpen}${inner}</p:spPr>`;
  return {
    ok: true,
    xml:
      shapeXml.slice(0, match.index) +
      rebuilt +
      shapeXml.slice(match.index + full.length),
  };
}

function applyPptxShapeMeta(
  shapeXml: string,
  spec: PptxShapeFormatSpec
): { ok: true; xml: string } | { ok: false; reason: string } {
  const match = /<p:cNvPr\b[^>]*>/.exec(shapeXml);
  if (!match) {
    return {
      ok: false,
      reason: '形状缺少 p:cNvPr 节点，无法设置名称/替代文字',
    };
  }
  let tag = match[0];
  if (spec.shapeName !== undefined) {
    tag = setXmlAttr(tag, 'name', spec.shapeName);
  }
  if (spec.altText !== undefined) {
    tag =
      spec.altText === ''
        ? removeXmlAttr(tag, 'descr')
        : setXmlAttr(tag, 'descr', spec.altText);
  }
  return {
    ok: true,
    xml:
      shapeXml.slice(0, match.index) +
      tag +
      shapeXml.slice(match.index + match[0].length),
  };
}

export function formatPptxShape(
  buffer: Buffer,
  props: Record<string, unknown>,
  pathRaw?: string
): OfficePptxFormattingOutcome {
  try {
    const parsed = parseFormatSpec(props);
    if (!parsed.ok) return parsed;
    const spec = parsed.spec;
    const path = (pathRaw ?? '').trim();
    const match = /^\/slide\[(\d+)\]\/shape\[(\d+)\]$/.exec(path);
    if (!match) {
      return {
        ok: false,
        reason: `format_shape 仅支持 /slide[N]/shape[M]（收到：${path || '(空)'}）`,
      };
    }
    const slideIndex = Number(match[1]);
    const shapeIndex = Number(match[2]);
    if (
      !Number.isInteger(slideIndex) ||
      slideIndex < 1 ||
      !Number.isInteger(shapeIndex) ||
      shapeIndex < 1
    ) {
      return { ok: false, reason: `幻灯片/形状序号非法：${path}` };
    }
    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, slideIndex);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return {
        ok: false,
        reason: `找不到幻灯片 /slide[${slideIndex}]（${slidePath ?? '无对应条目'}）`,
      };
    }
    const slideXml = zip.readText(slidePath);
    const treeOpen = /<p:spTree\b[^>]*>/.exec(slideXml);
    if (!treeOpen)
      return { ok: false, reason: 'pptx 幻灯片缺少 p:spTree 节点' };
    const treeStart = treeOpen.index + treeOpen[0].length;
    const treeClose = slideXml.indexOf('</p:spTree>', treeStart);
    if (treeClose < 0) return { ok: false, reason: 'pptx p:spTree 未闭合' };
    const treeXml = slideXml.slice(treeStart, treeClose);
    const ranges = findDirectChildTagRanges(treeXml, 'p:sp');
    if (shapeIndex > ranges.length) {
      return {
        ok: false,
        reason: `找不到形状 /slide[${slideIndex}]/shape[${shapeIndex}]（该页共 ${ranges.length} 个文本形状）`,
      };
    }
    const range = ranges[shapeIndex - 1]!;
    const shapeXml = treeXml.slice(range.start, range.end);
    const hasTextFormat =
      spec.bold !== undefined ||
      spec.italic !== undefined ||
      spec.underline !== undefined ||
      spec.strike !== undefined ||
      spec.fontSizeHundredths !== undefined ||
      spec.color !== undefined ||
      spec.highlightHex !== undefined ||
      spec.highlightRemoved === true ||
      spec.textCase !== undefined ||
      spec.fontName !== undefined;
    const hasShapeStyle =
      spec.fillColor !== undefined ||
      spec.fillRemoved === true ||
      spec.lineColor !== undefined ||
      spec.lineRemoved === true ||
      spec.lineWidthEmu !== undefined ||
      spec.lineDash !== undefined ||
      spec.offsetXEmu !== undefined ||
      spec.offsetYEmu !== undefined ||
      spec.widthEmu !== undefined ||
      spec.heightEmu !== undefined ||
      spec.rotationDegrees !== undefined ||
      spec.flipH !== undefined ||
      spec.flipV !== undefined ||
      spec.shadow !== undefined ||
      spec.shadowColor !== undefined ||
      spec.fillTransparencyPercent !== undefined ||
      spec.lineTransparencyPercent !== undefined ||
      spec.lineHeadArrow !== undefined ||
      spec.lineTailArrow !== undefined;
    const needsTextBody =
      hasTextFormat ||
      spec.alignment !== undefined ||
      spec.textAnchor !== undefined ||
      spec.textWrap !== undefined ||
      spec.textDirection !== undefined;
    const txBodyRe = /<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/;
    const txBodyMatch = txBodyRe.exec(shapeXml);
    if (needsTextBody && !txBodyMatch) {
      return {
        ok: false,
        reason: `形状 /slide[${slideIndex}]/shape[${shapeIndex}] 缺少可编辑文本主体 p:txBody`,
      };
    }
    let updatedShape = shapeXml;
    if (txBodyMatch) {
      const originalTxBody = txBodyMatch[0];
      const runRe = /<a:r\b[^>]*>[\s\S]*?<\/a:r>/g;
      const runCount = originalTxBody.match(runRe)?.length ?? 0;
      if (hasTextFormat && runCount === 0) {
        return {
          ok: false,
          reason: `形状 /slide[${slideIndex}]/shape[${shapeIndex}] 不包含可设置的文本 run（a:r）`,
        };
      }
      let nextTxBody = originalTxBody;
      if (spec.alignment !== undefined) {
        nextTxBody = applyAlignmentToParagraphs(nextTxBody, spec.alignment);
      }
      if (hasTextFormat) {
        nextTxBody = nextTxBody.replace(runRe, (runXml) =>
          applyRunFormatting(runXml, spec)
        );
      }
      if (
        spec.textAnchor !== undefined ||
        spec.textWrap !== undefined ||
        spec.textDirection !== undefined
      ) {
        const bodyPrMatch = /<a:bodyPr\b[^>]*\/?>/.exec(nextTxBody);
        if (!bodyPrMatch) {
          return {
            ok: false,
            reason: `形状 /slide[${slideIndex}]/shape[${shapeIndex}] 缺少 a:bodyPr 节点`,
          };
        }
        let updatedBodyPr = bodyPrMatch[0];
        if (spec.textAnchor !== undefined) {
          const anchorValue =
            spec.textAnchor === 'top'
              ? 't'
              : spec.textAnchor === 'middle'
                ? 'ctr'
                : 'b';
          updatedBodyPr = setXmlAttr(updatedBodyPr, 'anchor', anchorValue);
        }
        if (spec.textWrap !== undefined) {
          updatedBodyPr = setXmlAttr(updatedBodyPr, 'wrap', spec.textWrap);
        }
        if (spec.textDirection !== undefined) {
          updatedBodyPr =
            spec.textDirection === 'horizontal'
              ? removeXmlAttr(updatedBodyPr, 'vert')
              : setXmlAttr(
                  updatedBodyPr,
                  'vert',
                  spec.textDirection === 'vertical' ? 'vert' : 'vert270'
                );
        }
        nextTxBody =
          nextTxBody.slice(0, bodyPrMatch.index) +
          updatedBodyPr +
          nextTxBody.slice(bodyPrMatch.index + bodyPrMatch[0].length);
      }
      updatedShape =
        shapeXml.slice(0, txBodyMatch.index) +
        nextTxBody +
        shapeXml.slice(txBodyMatch.index + originalTxBody.length);
    }
    if (hasShapeStyle) {
      const styled = applyPptxShapeStyle(updatedShape, spec);
      if (!styled.ok) return styled;
      updatedShape = styled.xml;
    }
    if (spec.shapeName !== undefined || spec.altText !== undefined) {
      const metaApplied = applyPptxShapeMeta(updatedShape, spec);
      if (!metaApplied.ok) return metaApplied;
      updatedShape = metaApplied.xml;
    }
    const newTree =
      treeXml.slice(0, range.start) + updatedShape + treeXml.slice(range.end);
    const newSlide =
      slideXml.slice(0, treeStart) + newTree + slideXml.slice(treeClose);
    const out = rewriteZipEntry(
      buffer,
      slidePath,
      Buffer.from(newSlide, 'utf8')
    );
    const fields = Object.keys(spec);
    return {
      ok: true,
      buffer: out,
      summary: `pptx 形状 /slide[${slideIndex}]/shape[${shapeIndex}] 格式已更新（${fields.join(', ')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `形状文本格式设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
