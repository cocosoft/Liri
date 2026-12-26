/**
 * Office 文本格式编辑（原生 OOXML，2026-12-25 三批 / 六批 / 十六批 / 二十二批扩展）：
 * docx 段落格式 format_paragraph —— bold / italic / underline / strike / highlight_color /
 * alignment / color / font_size / font_name / letter_spacing / line_spacing / line_spacing_rule / space_before / space_after /
 * left_indent / right_indent / first_line_indent / paragraph_shading /
 * paragraph_border_style / paragraph_border_color / paragraph_border_size /
 * page_break_before / keep_with_next / keep_lines_together / vertical_align / all_caps / small_caps。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectBodyParagraphRanges,
  readDocxBody,
} from './NativeOfficeEdit';
import {
  removeXmlAttr,
  rewriteZipEntries,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export type OfficeFormattingEditOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

interface ParagraphFormatSpec {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  highlightHex?: string;
  highlightRemoved?: boolean;
  alignment?: 'left' | 'center' | 'right' | 'both';
  color?: string;
  fontSizeHalfPoints?: number;
  fontName?: string;
  characterSpacingTwips?: number;
  lineSpacingHundredths?: number;
  lineSpacingRule?: 'auto' | 'exact' | 'atLeast';
  spaceBeforeTwips?: number;
  spaceAfterTwips?: number;
  leftIndentTwips?: number;
  rightIndentTwips?: number;
  firstLineIndentTwips?: number;
  paragraphShadingHex?: string;
  paragraphShadingRemoved?: boolean;
  paragraphBorderStyle?: 'single' | 'double' | 'dashed' | 'dotted' | 'none';
  paragraphBorderColor?: string;
  paragraphBorderSizeEighthPt?: number;
  pageBreakBefore?: boolean;
  keepWithNext?: boolean;
  keepLinesTogether?: boolean;
  verticalAlign?: 'baseline' | 'superscript' | 'subscript';
  allCaps?: boolean;
  smallCaps?: boolean;
}

export const PPR_ORDER = [
  'w:pStyle',
  'w:keepNext',
  'w:keepLines',
  'w:pageBreakBefore',
  'w:framePr',
  'w:widowControl',
  'w:numPr',
  'w:suppressLineNumbers',
  'w:pBdr',
  'w:shd',
  'w:tabs',
  'w:suppressAutoHyphens',
  'w:kinsoku',
  'w:wordWrap',
  'w:overflowPunct',
  'w:topLinePunct',
  'w:autoSpaceDE',
  'w:autoSpaceDN',
  'w:bidi',
  'w:adjustRightInd',
  'w:snapToGrid',
  'w:spacing',
  'w:ind',
  'w:contextualSpacing',
  'w:mirrorIndents',
  'w:suppressOverlap',
  'w:jc',
  'w:textDirection',
  'w:textAlignment',
  'w:textboxTightWrap',
  'w:outlineLvl',
  'w:divId',
  'w:cnfStyle',
  'w:rPr',
  'w:sectPr',
  'w:pPrChange',
];

const RPR_ORDER = [
  'w:rStyle',
  'w:rFonts',
  'w:b',
  'w:bCs',
  'w:i',
  'w:iCs',
  'w:caps',
  'w:smallCaps',
  'w:strike',
  'w:dstrike',
  'w:outline',
  'w:shadow',
  'w:emboss',
  'w:imprint',
  'w:noProof',
  'w:snapToGrid',
  'w:vanish',
  'w:webHidden',
  'w:color',
  'w:spacing',
  'w:w',
  'w:kern',
  'w:position',
  'w:sz',
  'w:szCs',
  'w:highlight',
  'w:u',
  'w:effect',
  'w:bdr',
  'w:shd',
  'w:fitText',
  'w:vertAlign',
  'w:rtl',
  'w:cs',
  'w:em',
  'w:lang',
  'w:eastAsianLayout',
  'w:specVanish',
  'w:oMath',
];

function parseAlignment(
  raw: unknown
):
  | { ok: true; value: ParagraphFormatSpec['alignment'] }
  | { ok: false; reason: string }
  | { ok: true; value: undefined } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'alignment 必须是 left/center/right/both 字符串',
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'justify') return { ok: true, value: 'both' };
  if (
    normalized === 'left' ||
    normalized === 'center' ||
    normalized === 'right' ||
    normalized === 'both'
  ) {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    reason: `alignment 非法：${raw}（支持 left/center/right/both）`,
  };
}

function parseHexColor(
  raw: unknown
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'color 必须是 #RRGGBB 或 #RGB 字符串' };
  }
  const text = raw.trim().replace(/^#/, '');
  let full: string;
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    full = text
      .split('')
      .map((ch) => ch + ch)
      .join('')
      .toUpperCase();
  } else if (/^[0-9a-fA-F]{6}$/.test(text)) {
    full = text.toUpperCase();
  } else {
    return {
      ok: false,
      reason: `color 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
    };
  }
  return { ok: true, value: full };
}

function readBooleanProp(
  props: Record<string, unknown>,
  key: string
): { ok: true; value: boolean | undefined } | { ok: false; reason: string } {
  const raw = props[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'boolean') {
    return { ok: false, reason: `${key} 必须是布尔值` };
  }
  return { ok: true, value: raw };
}

function readFontSizeHalfPoints(
  raw: unknown
): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(num) || num < 1 || num > 400) {
    return { ok: false, reason: 'font_size 必须是 1–400 的整数（磅）' };
  }
  return { ok: true, value: num * 2 };
}

function readOptionalNumberRange(
  raw: unknown,
  key: string,
  min: number,
  max: number,
  unit: string
): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num < min || num > max) {
    return {
      ok: false,
      reason: `${key} 必须是 ${min}–${max} 的数值（${unit}）`,
    };
  }
  return { ok: true, value: num };
}

function parseFormatSpec(
  props: Record<string, unknown>
): { ok: true; spec: ParagraphFormatSpec } | { ok: false; reason: string } {
  const spec: ParagraphFormatSpec = {};
  let any = false;
  for (const key of ['bold', 'italic', 'underline', 'strike'] as const) {
    const parsed = readBooleanProp(props, key);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) {
      spec[key] = parsed.value;
      any = true;
    }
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
      if (!parsed.ok) return parsed;
      spec.highlightHex = parsed.value;
      any = true;
    }
  }
  if (props.paragraph_shading !== undefined) {
    if (typeof props.paragraph_shading !== 'string') {
      return {
        ok: false,
        reason: 'paragraph_shading 必须是 #RRGGBB/#RGB 或 none 字符串',
      };
    }
    if (props.paragraph_shading.trim().toLowerCase() === 'none') {
      spec.paragraphShadingRemoved = true;
      any = true;
    } else {
      const parsedShading = parseHexColor(props.paragraph_shading);
      if (!parsedShading.ok) {
        return {
          ok: false,
          reason: parsedShading.reason.replace('color', 'paragraph_shading'),
        };
      }
      spec.paragraphShadingHex = parsedShading.value;
      any = true;
    }
  }
  if (props.paragraph_border_style !== undefined) {
    if (typeof props.paragraph_border_style !== 'string') {
      return {
        ok: false,
        reason:
          'paragraph_border_style 必须是 single/double/dashed/dotted/none 字符串',
      };
    }
    const normalized = props.paragraph_border_style.trim().toLowerCase();
    if (
      normalized !== 'single' &&
      normalized !== 'double' &&
      normalized !== 'dashed' &&
      normalized !== 'dotted' &&
      normalized !== 'none'
    ) {
      return {
        ok: false,
        reason: `paragraph_border_style 非法：${props.paragraph_border_style}（支持 single/double/dashed/dotted/none）`,
      };
    }
    spec.paragraphBorderStyle = normalized;
    any = true;
  }
  if (props.paragraph_border_color !== undefined) {
    if (spec.paragraphBorderStyle === undefined) {
      return {
        ok: false,
        reason: 'paragraph_border_color 需要同时提供 paragraph_border_style',
      };
    }
    const parsedBorderColor = parseHexColor(props.paragraph_border_color);
    if (!parsedBorderColor.ok) {
      return {
        ok: false,
        reason: parsedBorderColor.reason.replace(
          'color',
          'paragraph_border_color'
        ),
      };
    }
    spec.paragraphBorderColor = parsedBorderColor.value;
    any = true;
  }
  if (props.paragraph_border_size !== undefined) {
    if (spec.paragraphBorderStyle === undefined) {
      return {
        ok: false,
        reason: 'paragraph_border_size 需要同时提供 paragraph_border_style',
      };
    }
    const parsedBorderSize = readOptionalNumberRange(
      props.paragraph_border_size,
      'paragraph_border_size',
      0.25,
      12,
      '磅'
    );
    if (!parsedBorderSize.ok) return parsedBorderSize;
    if (parsedBorderSize.value !== undefined) {
      spec.paragraphBorderSizeEighthPt = Math.round(parsedBorderSize.value * 8);
      any = true;
    }
  }
  for (const key of ['all_caps', 'small_caps'] as const) {
    const parsed = readBooleanProp(props, key);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) {
      if (key === 'all_caps') spec.allCaps = parsed.value;
      else spec.smallCaps = parsed.value;
      any = true;
    }
  }
  for (const key of [
    'page_break_before',
    'keep_with_next',
    'keep_lines_together',
  ] as const) {
    const parsed = readBooleanProp(props, key);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) {
      if (key === 'page_break_before') spec.pageBreakBefore = parsed.value;
      else if (key === 'keep_with_next') spec.keepWithNext = parsed.value;
      else spec.keepLinesTogether = parsed.value;
      any = true;
    }
  }
  if (props.vertical_align !== undefined) {
    if (typeof props.vertical_align !== 'string') {
      return {
        ok: false,
        reason: 'vertical_align 必须是 baseline/superscript/subscript 字符串',
      };
    }
    const normalized = props.vertical_align.trim().toLowerCase();
    if (
      normalized !== 'baseline' &&
      normalized !== 'superscript' &&
      normalized !== 'subscript'
    ) {
      return {
        ok: false,
        reason: `vertical_align 非法：${props.vertical_align}（支持 baseline/superscript/subscript）`,
      };
    }
    spec.verticalAlign = normalized;
    any = true;
  }
  const alignment = parseAlignment(props.alignment);
  if (!alignment.ok) return alignment;
  if (alignment.value !== undefined) {
    spec.alignment = alignment.value;
    any = true;
  }
  if (props.color !== undefined) {
    const parsedColor = parseHexColor(props.color);
    if (!parsedColor.ok) return parsedColor;
    spec.color = parsedColor.value;
    any = true;
  }
  const fontSize = readFontSizeHalfPoints(props.font_size);
  if (!fontSize.ok) return fontSize;
  if (fontSize.value !== undefined) {
    spec.fontSizeHalfPoints = fontSize.value;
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
  const letterSpacing = readOptionalNumberRange(
    props.letter_spacing,
    'letter_spacing',
    -10,
    100,
    '磅'
  );
  if (!letterSpacing.ok) return letterSpacing;
  if (letterSpacing.value !== undefined) {
    spec.characterSpacingTwips = Math.round(letterSpacing.value * 20);
    any = true;
  }
  let lineSpacingRule: 'auto' | 'exact' | 'atLeast' | undefined;
  if (props.line_spacing_rule !== undefined) {
    if (typeof props.line_spacing_rule !== 'string') {
      return {
        ok: false,
        reason: 'line_spacing_rule 必须是 multiple/exact/atLeast 字符串',
      };
    }
    const normalizedRule = props.line_spacing_rule.trim().toLowerCase();
    if (normalizedRule === 'multiple') lineSpacingRule = 'auto';
    else if (normalizedRule === 'exact') lineSpacingRule = 'exact';
    else if (normalizedRule === 'atleast') lineSpacingRule = 'atLeast';
    else {
      return {
        ok: false,
        reason: `line_spacing_rule 非法：${props.line_spacing_rule}（支持 multiple/exact/atLeast）`,
      };
    }
  }
  const usesPointSpacing =
    lineSpacingRule === 'exact' || lineSpacingRule === 'atLeast';
  const lineSpacing = readOptionalNumberRange(
    props.line_spacing,
    'line_spacing',
    usesPointSpacing ? 1 : 0.5,
    usesPointSpacing ? 1000 : 10,
    usesPointSpacing ? '磅' : '倍数'
  );
  if (!lineSpacing.ok) return lineSpacing;
  if (lineSpacing.value !== undefined) {
    spec.lineSpacingHundredths = Math.round(
      lineSpacing.value * (usesPointSpacing ? 20 : 240)
    );
    if (lineSpacingRule !== undefined) spec.lineSpacingRule = lineSpacingRule;
    any = true;
  } else if (lineSpacingRule !== undefined) {
    return {
      ok: false,
      reason: 'line_spacing_rule 需要同时提供 line_spacing',
    };
  }
  const spaceBefore = readOptionalNumberRange(
    props.space_before,
    'space_before',
    0,
    500,
    '磅'
  );
  if (!spaceBefore.ok) return spaceBefore;
  if (spaceBefore.value !== undefined) {
    spec.spaceBeforeTwips = Math.round(spaceBefore.value * 20);
    any = true;
  }
  const spaceAfter = readOptionalNumberRange(
    props.space_after,
    'space_after',
    0,
    500,
    '磅'
  );
  if (!spaceAfter.ok) return spaceAfter;
  if (spaceAfter.value !== undefined) {
    spec.spaceAfterTwips = Math.round(spaceAfter.value * 20);
    any = true;
  }
  const leftIndent = readOptionalNumberRange(
    props.left_indent,
    'left_indent',
    0,
    10,
    'cm'
  );
  if (!leftIndent.ok) return leftIndent;
  if (leftIndent.value !== undefined) {
    spec.leftIndentTwips = Math.round((leftIndent.value * 1440) / 2.54);
    any = true;
  }
  const rightIndent = readOptionalNumberRange(
    props.right_indent,
    'right_indent',
    0,
    10,
    'cm'
  );
  if (!rightIndent.ok) return rightIndent;
  if (rightIndent.value !== undefined) {
    spec.rightIndentTwips = Math.round((rightIndent.value * 1440) / 2.54);
    any = true;
  }
  const firstLineIndent = readOptionalNumberRange(
    props.first_line_indent,
    'first_line_indent',
    -10,
    10,
    'cm'
  );
  if (!firstLineIndent.ok) return firstLineIndent;
  if (firstLineIndent.value !== undefined) {
    spec.firstLineIndentTwips = Math.round(
      (firstLineIndent.value * 1440) / 2.54
    );
    any = true;
  }
  if (!any) {
    return {
      ok: false,
      reason:
        'format_paragraph 至少需要提供 bold / italic / underline / strike / highlight_color / alignment / color / font_size / font_name / line_spacing / line_spacing_rule / space_before / space_after / left_indent / right_indent / first_line_indent / paragraph_shading / paragraph_border_style / paragraph_border_color / paragraph_border_size / page_break_before / keep_with_next / keep_lines_together / vertical_align / all_caps / small_caps 之一',
    };
  }
  return { ok: true, spec };
}

export function childTagPattern(tagName: string): RegExp {
  return new RegExp(
    `<${tagName}\\b[^>]*\\/>|<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`
  );
}

export function removeChildTags(container: string, tagName: string): string {
  return container.replace(
    new RegExp(childTagPattern(tagName).source, 'g'),
    ''
  );
}

export function insertChildInOrder(
  innerXml: string,
  newTagName: string,
  newTagXml: string,
  order: readonly string[]
): string {
  const targetIndex = order.indexOf(newTagName);
  if (targetIndex < 0) return innerXml + newTagXml;
  const childOpenRe = /<([A-Za-z0-9_:-]+)\b[^>]*?>/g;
  let match: RegExpExecArray | null;
  while ((match = childOpenRe.exec(innerXml))) {
    if (innerXml[match.index + 1] === '/') continue;
    const name = match[1]!;
    const idx = order.indexOf(name);
    if (idx > targetIndex) {
      return (
        innerXml.slice(0, match.index) + newTagXml + innerXml.slice(match.index)
      );
    }
  }
  return innerXml + newTagXml;
}

export function upsertChildInner(
  innerXml: string,
  tagName: string,
  newTagXml: string,
  order: readonly string[]
): string {
  const pattern = childTagPattern(tagName);
  const existing = pattern.exec(innerXml);
  if (existing) {
    return innerXml.replace(existing[0], newTagXml);
  }
  return insertChildInOrder(innerXml, tagName, newTagXml, order);
}

export function openTagFromFull(full: string, tagName: string): string {
  const open = new RegExp(`^<${tagName}\\b[^>]*>`).exec(full)?.[0];
  return open ?? `<${tagName}>`;
}

export function updateParagraphPPr(
  paraXml: string,
  updater: (pPrInner: string) => string
): string {
  const selfClosing = /^<w:p\b([^>]*?)\/\s*>$/.exec(paraXml.trim());
  const initialInner = updater('');
  if (selfClosing) {
    const attrs = selfClosing[1]!.replace(/\/\s*$/, '');
    return `<w:p${attrs}><w:pPr>${initialInner}</w:pPr></w:p>`;
  }
  const openTag = /^<w:p\b[^>]*>/.exec(paraXml)?.[0];
  if (!openTag) return paraXml;
  const closeIndex = paraXml.lastIndexOf('</w:p>');
  if (closeIndex < 0) return paraXml;
  const inner = paraXml.slice(openTag.length, closeIndex);
  const existing = childTagPattern('w:pPr').exec(inner);
  let newInner: string;
  if (existing) {
    const full = existing[0];
    const pPrOpen = openTagFromFull(full, 'w:pPr');
    const selfClosingPPr = /\/\s*>$/.test(pPrOpen);
    const pPrInner = selfClosingPPr
      ? ''
      : full.slice(pPrOpen.length, full.lastIndexOf('</w:pPr>'));
    const updatedInner = updater(pPrInner);
    const rebuilt = `${pPrOpen.replace(/\/\s*>$/, '>')}${updatedInner}</w:pPr>`;
    newInner = inner.replace(full, rebuilt);
  } else {
    newInner = `<w:pPr>${initialInner}</w:pPr>` + inner;
  }
  return openTag + newInner + paraXml.slice(closeIndex);
}

function applyParagraphAlignment(paraXml: string, alignment: string): string {
  const newJc = `<w:jc w:val="${alignment}"/>`;
  return updateParagraphPPr(paraXml, (pPrInner) =>
    upsertChildInner(pPrInner, 'w:jc', newJc, PPR_ORDER)
  );
}

function applyParagraphSpacing(
  paraXml: string,
  spec: ParagraphFormatSpec
): string {
  if (
    spec.lineSpacingHundredths === undefined &&
    spec.spaceBeforeTwips === undefined &&
    spec.spaceAfterTwips === undefined
  ) {
    return paraXml;
  }
  return updateParagraphPPr(paraXml, (pPrInner) => {
    const existing = childTagPattern('w:spacing').exec(pPrInner);
    let spacingTag = existing
      ? openTagFromFull(existing[0], 'w:spacing')
      : '<w:spacing/>';
    if (!/\/\s*>$/.test(spacingTag))
      spacingTag = spacingTag.replace(/>$/, '/>');
    if (spec.lineSpacingHundredths !== undefined) {
      spacingTag = setXmlAttr(
        spacingTag,
        'w:line',
        String(spec.lineSpacingHundredths)
      );
      spacingTag = setXmlAttr(
        spacingTag,
        'w:lineRule',
        spec.lineSpacingRule ?? 'auto'
      );
    }
    if (spec.spaceBeforeTwips !== undefined) {
      spacingTag = setXmlAttr(
        spacingTag,
        'w:before',
        String(spec.spaceBeforeTwips)
      );
    }
    if (spec.spaceAfterTwips !== undefined) {
      spacingTag = setXmlAttr(
        spacingTag,
        'w:after',
        String(spec.spaceAfterTwips)
      );
    }
    return upsertChildInner(pPrInner, 'w:spacing', spacingTag, PPR_ORDER);
  });
}

function applyParagraphIndent(
  paraXml: string,
  spec: ParagraphFormatSpec
): string {
  if (
    spec.leftIndentTwips === undefined &&
    spec.rightIndentTwips === undefined &&
    spec.firstLineIndentTwips === undefined
  ) {
    return paraXml;
  }
  return updateParagraphPPr(paraXml, (pPrInner) => {
    const existing = childTagPattern('w:ind').exec(pPrInner);
    let indTag = existing ? openTagFromFull(existing[0], 'w:ind') : '<w:ind/>';
    if (!/\/\s*>$/.test(indTag)) indTag = indTag.replace(/>$/, '/>');
    if (spec.leftIndentTwips !== undefined) {
      indTag = setXmlAttr(indTag, 'w:left', String(spec.leftIndentTwips));
    }
    if (spec.rightIndentTwips !== undefined) {
      indTag = setXmlAttr(indTag, 'w:right', String(spec.rightIndentTwips));
    }
    if (spec.firstLineIndentTwips !== undefined) {
      indTag = removeXmlAttr(indTag, 'w:firstLine');
      indTag = removeXmlAttr(indTag, 'w:hanging');
      if (spec.firstLineIndentTwips < 0) {
        indTag = setXmlAttr(
          indTag,
          'w:hanging',
          String(-spec.firstLineIndentTwips)
        );
      } else {
        indTag = setXmlAttr(
          indTag,
          'w:firstLine',
          String(spec.firstLineIndentTwips)
        );
      }
    }
    return upsertChildInner(pPrInner, 'w:ind', indTag, PPR_ORDER);
  });
}

function applyParagraphLayout(
  paraXml: string,
  spec: ParagraphFormatSpec
): string {
  const booleanTags: Array<
    ['w:pageBreakBefore' | 'w:keepNext' | 'w:keepLines', boolean | undefined]
  > = [
    ['w:pageBreakBefore', spec.pageBreakBefore],
    ['w:keepNext', spec.keepWithNext],
    ['w:keepLines', spec.keepLinesTogether],
  ];
  const hasLayout =
    spec.paragraphShadingRemoved === true ||
    spec.paragraphShadingHex !== undefined ||
    spec.paragraphBorderStyle !== undefined ||
    booleanTags.some(([, value]) => value !== undefined);
  if (!hasLayout) return paraXml;
  return updateParagraphPPr(paraXml, (pPrInner) => {
    let next = pPrInner;
    for (const [tagName, value] of booleanTags) {
      if (value === undefined) continue;
      if (value) {
        next = upsertChildInner(next, tagName, `<${tagName}/>`, PPR_ORDER);
      } else {
        next = removeChildTags(next, tagName);
      }
    }
    if (spec.paragraphShadingRemoved) {
      next = removeChildTags(next, 'w:shd');
    } else if (spec.paragraphShadingHex !== undefined) {
      next = upsertChildInner(
        next,
        'w:shd',
        `<w:shd w:val="clear" w:color="auto" w:fill="${spec.paragraphShadingHex}"/>`,
        PPR_ORDER
      );
    }
    if (spec.paragraphBorderStyle !== undefined) {
      const sides = ['top', 'left', 'bottom', 'right'] as const;
      const borderXml =
        spec.paragraphBorderStyle === 'none'
          ? `<w:pBdr>${sides
              .map((side) => `<w:${side} w:val="nil"/>`)
              .join('')}</w:pBdr>`
          : `<w:pBdr>${sides
              .map(
                (side) =>
                  `<w:${side} w:val="${spec.paragraphBorderStyle}" w:sz="${
                    spec.paragraphBorderSizeEighthPt ?? 8
                  }" w:space="1" w:color="${spec.paragraphBorderColor ?? 'auto'}"/>`
              )
              .join('')}</w:pBdr>`;
      next = upsertChildInner(next, 'w:pBdr', borderXml, PPR_ORDER);
    }
    return next;
  });
}

function applyRunFormatting(runXml: string, spec: ParagraphFormatSpec): string {
  if (/^<w:r\b[^>]*\/\s*>$/.test(runXml.trim())) return runXml;
  const openTag = /^<w:r\b[^>]*>/.exec(runXml)?.[0];
  if (!openTag) return runXml;
  const closeIndex = runXml.lastIndexOf('</w:r>');
  if (closeIndex < 0) return runXml;
  let inner = runXml.slice(openTag.length, closeIndex);
  const rPrPattern = childTagPattern('w:rPr');
  const existing = rPrPattern.exec(inner);
  let rPrOpen = '<w:rPr>';
  let rPrInner = '';
  let rPrStart = -1;
  let rPrEnd = -1;
  if (existing) {
    const full = existing[0];
    const open = openTagFromFull(full, 'w:rPr');
    const selfClosing = /\/\s*>$/.test(open);
    rPrOpen = selfClosing ? open.replace(/\/\s*>$/, '>') : open;
    rPrInner = selfClosing
      ? ''
      : full.slice(open.length, full.lastIndexOf('</w:rPr>'));
    rPrStart = existing.index;
    rPrEnd = existing.index + full.length;
  }
  const setOrRemove = (
    tagName: 'w:b' | 'w:i' | 'w:u' | 'w:strike' | 'w:caps' | 'w:smallCaps',
    value: boolean | undefined,
    enabledXml: string
  ): void => {
    if (value === undefined) return;
    if (value) {
      rPrInner = upsertChildInner(rPrInner, tagName, enabledXml, RPR_ORDER);
    } else {
      rPrInner = removeChildTags(rPrInner, tagName);
    }
  };
  setOrRemove('w:b', spec.bold, '<w:b/>');
  setOrRemove('w:i', spec.italic, '<w:i/>');
  setOrRemove('w:u', spec.underline, '<w:u w:val="single"/>');
  setOrRemove('w:strike', spec.strike, '<w:strike/>');
  setOrRemove('w:caps', spec.allCaps, '<w:caps/>');
  setOrRemove('w:smallCaps', spec.smallCaps, '<w:smallCaps/>');
  if (spec.characterSpacingTwips !== undefined) {
    if (spec.characterSpacingTwips === 0) {
      rPrInner = removeChildTags(rPrInner, 'w:spacing');
    } else {
      rPrInner = upsertChildInner(
        rPrInner,
        'w:spacing',
        `<w:spacing w:val="${spec.characterSpacingTwips}"/>`,
        RPR_ORDER
      );
    }
  }
  if (spec.verticalAlign !== undefined) {
    if (spec.verticalAlign === 'baseline') {
      rPrInner = removeChildTags(rPrInner, 'w:vertAlign');
    } else {
      rPrInner = upsertChildInner(
        rPrInner,
        'w:vertAlign',
        `<w:vertAlign w:val="${spec.verticalAlign}"/>`,
        RPR_ORDER
      );
    }
  }
  if (spec.highlightRemoved) {
    rPrInner = removeChildTags(rPrInner, 'w:shd');
  } else if (spec.highlightHex !== undefined) {
    rPrInner = upsertChildInner(
      rPrInner,
      'w:shd',
      `<w:shd w:val="clear" w:color="auto" w:fill="${spec.highlightHex}"/>`,
      RPR_ORDER
    );
  }
  if (spec.fontName !== undefined) {
    const existingFonts = childTagPattern('w:rFonts').exec(rPrInner);
    let rFontsTag = `<w:rFonts w:ascii="${xmlEscape(spec.fontName)}" w:hAnsi="${xmlEscape(spec.fontName)}" w:eastAsia="${xmlEscape(spec.fontName)}" w:cs="${xmlEscape(spec.fontName)}"/>`;
    if (existingFonts) {
      let tag = openTagFromFull(existingFonts[0], 'w:rFonts');
      if (!/\/\s*>$/.test(tag)) tag = tag.replace(/>$/, '/>');
      tag = setXmlAttr(tag, 'w:ascii', spec.fontName);
      tag = setXmlAttr(tag, 'w:hAnsi', spec.fontName);
      tag = setXmlAttr(tag, 'w:eastAsia', spec.fontName);
      tag = setXmlAttr(tag, 'w:cs', spec.fontName);
      rFontsTag = tag;
    }
    rPrInner = upsertChildInner(rPrInner, 'w:rFonts', rFontsTag, RPR_ORDER);
  }
  if (spec.color !== undefined) {
    rPrInner = upsertChildInner(
      rPrInner,
      'w:color',
      `<w:color w:val="${spec.color}"/>`,
      RPR_ORDER
    );
  }
  if (spec.fontSizeHalfPoints !== undefined) {
    rPrInner = upsertChildInner(
      rPrInner,
      'w:sz',
      `<w:sz w:val="${spec.fontSizeHalfPoints}"/>`,
      RPR_ORDER
    );
    rPrInner = upsertChildInner(
      rPrInner,
      'w:szCs',
      `<w:szCs w:val="${spec.fontSizeHalfPoints}"/>`,
      RPR_ORDER
    );
  }
  const rebuiltRPr = `${rPrOpen}${rPrInner}</w:rPr>`;
  if (rPrStart >= 0) {
    inner = inner.slice(0, rPrStart) + rebuiltRPr + inner.slice(rPrEnd);
  } else {
    inner = rebuiltRPr + inner;
  }
  return openTag + inner + runXml.slice(closeIndex);
}

function applyParagraphFormat(
  paraXml: string,
  spec: ParagraphFormatSpec
): string {
  let updated = spec.alignment
    ? applyParagraphAlignment(paraXml, spec.alignment)
    : paraXml;
  updated = applyParagraphSpacing(updated, spec);
  updated = applyParagraphIndent(updated, spec);
  updated = applyParagraphLayout(updated, spec);
  const runRe = /<w:r\b[^>]*\/>|<w:r\b[^>]*>[\s\S]*?<\/w:r>/g;
  updated = updated.replace(runRe, (runXml) =>
    applyRunFormatting(runXml, spec)
  );
  return updated;
}

/** docx 段落格式（path 省略或 /body 表示全部直接段落；/body/p[N] 单段）。 */
export function formatDocxParagraph(
  buffer: Buffer,
  props: Record<string, unknown>,
  pathRaw?: string
): OfficeFormattingEditOutcome {
  try {
    const parsedSpec = parseFormatSpec(props);
    if (!parsedSpec.ok) return parsedSpec;
    const spec = parsedSpec.spec;
    const path = (pathRaw ?? '').trim();
    let selectedIndexes: number[] | 'all';
    if (!path || path === '/body') {
      selectedIndexes = 'all';
    } else {
      const match = /^\/body\/p\[(\d+)\]$/.exec(path);
      if (!match) {
        return {
          ok: false,
          reason: `format_paragraph 仅支持 /body/p[N] 或 /body（全部正文段落；收到：${path}）`,
        };
      }
      const index = Number(match[1]);
      if (!Number.isInteger(index) || index < 1) {
        return { ok: false, reason: `段落序号非法：${match[1]}` };
      }
      selectedIndexes = [index];
    }
    const zip = ZipArchive.open(buffer);
    if (!zip.names().includes('word/document.xml')) {
      return { ok: false, reason: 'docx 缺少 word/document.xml' };
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };
    const ranges = findDirectBodyParagraphRanges(body.bodyXml);
    if (ranges.length === 0) {
      return { ok: false, reason: 'docx 正文没有可格式化段落' };
    }
    const indexes =
      selectedIndexes === 'all'
        ? ranges.map((_, index) => index)
        : selectedIndexes.map((index) => index - 1);
    for (const index of indexes) {
      if (index < 0 || index >= ranges.length) {
        return {
          ok: false,
          reason: `找不到段落 /body/p[${index + 1}]（文档共 ${ranges.length} 段）`,
        };
      }
    }
    const sorted = [...indexes].sort((a, b) => a - b);
    let cursor = 0;
    let newBody = '';
    for (const index of sorted) {
      const range = ranges[index]!;
      newBody += body.bodyXml.slice(cursor, range.start);
      const paraXml = body.bodyXml.slice(range.start, range.end);
      newBody += applyParagraphFormat(paraXml, spec);
      cursor = range.end;
    }
    newBody += body.bodyXml.slice(cursor);
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    const out = rewriteZipEntries(
      buffer,
      new Map([['word/document.xml', Buffer.from(newDoc, 'utf8')]])
    );
    const fields = Object.keys(spec);
    return {
      ok: true,
      buffer: out,
      summary: `docx 段落格式已更新（${sorted.length} 段：${fields.join(', ')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `段落格式设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
