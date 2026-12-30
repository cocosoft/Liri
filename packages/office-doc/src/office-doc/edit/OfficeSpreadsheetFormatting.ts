/**
 * xlsx 单元格样式格式（原生 OOXML，2026-12-25 六批）：
 * - op=format_cells props { range, sheet?, bold?, italic?, underline?, strike?, locked?, formula_hidden?, font_size?,
 *   font_name?, font_color?, fill_color?, horizontal?, vertical?, wrap_text?,
 *   text_rotation?, indent?, shrink_to_fit?, number_format?, border_style?, border_color? }
 * - 维护 xl/styles.xml 的 fonts / fills / numFmts / cellXfs，并回写工作表单元格 s 索引。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  columnIndexToName,
  columnNameToIndex,
  parseA1Range,
  parseSheetNameProp,
} from './OfficeSheetLayoutEdit';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import {
  getXmlAttr,
  mutateZipEntries,
  removeXmlAttr,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export type OfficeSpreadsheetFormattingOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const MAX_FORMAT_CELLS = 50000;
const FONT_CHILD_ORDER = [
  'b',
  'i',
  'strike',
  'condense',
  'extend',
  'outline',
  'shadow',
  'u',
  'vertAlign',
  'sz',
  'color',
  'name',
  'family',
  'charset',
  'scheme',
];

type HorizontalAlignment = 'left' | 'center' | 'right' | 'justify' | 'general';
type VerticalAlignment = 'top' | 'center' | 'bottom';
type BorderStyle = 'thin' | 'medium' | 'thick' | 'dashed' | 'dotted' | 'none';

interface XlsxCellFormatSpec {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  locked?: boolean;
  formulaHidden?: boolean;
  fontSize?: number;
  fontName?: string;
  fontColor?: string;
  fillColor?: string;
  horizontal?: HorizontalAlignment;
  vertical?: VerticalAlignment;
  wrapText?: boolean;
  textRotation?: number;
  indent?: number;
  shrinkToFit?: boolean;
  numberFormat?: string;
  borderStyle?: BorderStyle;
  borderColor?: string;
}

interface XmlBlock {
  full: string;
  openTag: string;
  inner: string;
  index: number;
  selfClosing: boolean;
}

interface StylesState {
  xml: string;
  fonts: string[];
  fills: string[];
  xfs: string[];
  numFmts: string[];
  borders: string[];
  fontsChanged: boolean;
  fillsChanged: boolean;
  xfsChanged: boolean;
  numFmtsChanged: boolean;
  bordersChanged: boolean;
  derivedByOld: Map<number, number>;
  spec: XlsxCellFormatSpec;
}

function parseHexColor(
  raw: unknown,
  key: string
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: `${key} 必须是 #RRGGBB 或 #RGB 字符串` };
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
    reason: `${key} 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
  };
}

function parseAlignment<T extends string>(
  raw: unknown,
  key: string,
  allowed: readonly T[]
): { ok: true; value: T | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: `${key} 必须是 ${allowed.join('/')} 字符串`,
    };
  }
  const normalized = raw.trim().toLowerCase();
  const hit = allowed.find((value) => value === normalized);
  if (!hit) {
    return {
      ok: false,
      reason: `${key} 非法：${raw}（支持 ${allowed.join('/')}）`,
    };
  }
  return { ok: true, value: hit };
}

function parseBorderSpec(
  props: Record<string, unknown>,
  spec: XlsxCellFormatSpec
): { ok: true; any: boolean } | { ok: false; reason: string } {
  let any = false;
  if (props.border_style !== undefined) {
    if (typeof props.border_style !== 'string') {
      return {
        ok: false,
        reason:
          'border_style 必须是 thin/medium/thick/dashed/dotted/none 字符串',
      };
    }
    const normalized = props.border_style.trim().toLowerCase();
    if (
      normalized !== 'thin' &&
      normalized !== 'medium' &&
      normalized !== 'thick' &&
      normalized !== 'dashed' &&
      normalized !== 'dotted' &&
      normalized !== 'none'
    ) {
      return {
        ok: false,
        reason: `border_style 非法：${props.border_style}（支持 thin/medium/thick/dashed/dotted/none）`,
      };
    }
    spec.borderStyle = normalized as BorderStyle;
    any = true;
  }
  if (props.border_color !== undefined) {
    const parsed = parseHexColor(props.border_color, 'border_color');
    if (!parsed.ok) return parsed;
    spec.borderColor = parsed.value;
    any = true;
  }
  if (spec.borderColor !== undefined && spec.borderStyle === undefined) {
    return { ok: false, reason: 'border_color 需要同时提供 border_style' };
  }
  return { ok: true, any };
}

function parseFormatSpec(
  props: Record<string, unknown>
): { ok: true; spec: XlsxCellFormatSpec } | { ok: false; reason: string } {
  const spec: XlsxCellFormatSpec = {};
  let any = false;
  for (const key of [
    'bold',
    'italic',
    'underline',
    'strike',
    'locked',
    'formula_hidden',
    'wrap_text',
    'shrink_to_fit',
  ] as const) {
    const value = props[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      return { ok: false, reason: `${key} 必须是布尔值` };
    }
    if (key === 'wrap_text') spec.wrapText = value;
    else if (key === 'shrink_to_fit') spec.shrinkToFit = value;
    else if (key === 'formula_hidden') spec.formulaHidden = value;
    else spec[key] = value;
    any = true;
  }
  if (props.text_rotation !== undefined) {
    const raw = props.text_rotation;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    if (!Number.isInteger(value) || value < 0 || value > 180) {
      return {
        ok: false,
        reason: 'text_rotation 必须是 0–180 的整数（度）',
      };
    }
    spec.textRotation = value;
    any = true;
  }
  if (props.indent !== undefined) {
    const raw = props.indent;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : NaN;
    if (!Number.isInteger(value) || value < 0 || value > 250) {
      return {
        ok: false,
        reason: 'indent 必须是 0–250 的整数（缩进级别）',
      };
    }
    spec.indent = value;
    any = true;
  }
  const horizontal = parseAlignment(props.horizontal, 'horizontal', [
    'left',
    'center',
    'right',
    'justify',
    'general',
  ] as const);
  if (!horizontal.ok) return horizontal;
  if (horizontal.value !== undefined) {
    spec.horizontal = horizontal.value;
    any = true;
  }
  const vertical = parseAlignment(props.vertical, 'vertical', [
    'top',
    'center',
    'bottom',
  ] as const);
  if (!vertical.ok) return vertical;
  if (vertical.value !== undefined) {
    spec.vertical = vertical.value;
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
    spec.fontSize = value;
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
  if (props.font_color !== undefined) {
    const parsed = parseHexColor(props.font_color, 'font_color');
    if (!parsed.ok) return parsed;
    spec.fontColor = parsed.value;
    any = true;
  }
  if (props.fill_color !== undefined) {
    const parsed = parseHexColor(props.fill_color, 'fill_color');
    if (!parsed.ok) return parsed;
    spec.fillColor = parsed.value;
    any = true;
  }
  if (props.number_format !== undefined) {
    if (typeof props.number_format !== 'string') {
      return { ok: false, reason: 'number_format 必须是非空字符串' };
    }
    if (props.number_format.trim() === '' || props.number_format.length > 200) {
      return {
        ok: false,
        reason: 'number_format 必须是非空字符串（不超过 200 字符）',
      };
    }
    spec.numberFormat = props.number_format;
    any = true;
  }
  const border = parseBorderSpec(props, spec);
  if (!border.ok) return border;
  if (border.any) any = true;
  if (!any) {
    return {
      ok: false,
      reason:
        'format_cells 至少需要提供 bold / italic / underline / strike / locked / formula_hidden / font_size / font_name / font_color / fill_color / horizontal / vertical / wrap_text / text_rotation / indent / shrink_to_fit / number_format / border_style / border_color 之一',
    };
  }
  return { ok: true, spec };
}

function hasFontSpec(spec: XlsxCellFormatSpec): boolean {
  return (
    spec.bold !== undefined ||
    spec.italic !== undefined ||
    spec.underline !== undefined ||
    spec.strike !== undefined ||
    spec.fontSize !== undefined ||
    spec.fontName !== undefined ||
    spec.fontColor !== undefined
  );
}

function findBlock(xml: string, tagName: string, from = 0): XmlBlock | null {
  const re = new RegExp(
    `<${tagName}\\b[^>]*\\/>|<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`,
    'g'
  );
  re.lastIndex = from;
  const match = re.exec(xml);
  if (!match) return null;
  const full = match[0];
  const openTag = /^<[^>]+>/.exec(full)?.[0] ?? `<${tagName}>`;
  const selfClosing = /\/\s*>$/.test(openTag);
  const inner = selfClosing
    ? ''
    : full.slice(openTag.length, full.length - `</${tagName}>`.length);
  return { full, openTag, inner, index: match.index, selfClosing };
}

function buildBlock(
  tagName: string,
  openTagTemplate: string,
  inner: string,
  count?: number
): string {
  let open = openTagTemplate;
  if (count !== undefined) open = setXmlAttr(open, 'count', String(count));
  if (/\/\s*>$/.test(open)) open = open.replace(/\/\s*>$/, '>');
  return `${open}${inner}</${tagName}>`;
}

function parseChildElements(inner: string, tagName: string): string[] {
  const re = new RegExp(
    `<${tagName}\\b[^>]*\\/>|<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`,
    'g'
  );
  const elements: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(inner))) elements.push(match[0]);
  return elements;
}

function extractInner(full: string, tagName: string): string {
  const open = new RegExp(`^<${tagName}\\b[^>]*>`).exec(full)?.[0];
  if (!open || /\/\s*>$/.test(open)) return '';
  const close = `</${tagName}>`;
  const index = full.lastIndexOf(close);
  return index >= 0 ? full.slice(open.length, index) : '';
}

function buildFontXml(
  baseFontXml: string | undefined,
  spec: XlsxCellFormatSpec
): string {
  const baseInner = baseFontXml ? extractInner(baseFontXml, 'font') : '';
  const baseTags = baseInner.match(/<[^>]+>/g) ?? [];
  const removeNames = new Set<string>();
  const replacement = new Map<string, string>();
  if (spec.bold !== undefined) {
    removeNames.add('b');
    if (spec.bold) replacement.set('b', '<b/>');
  }
  if (spec.italic !== undefined) {
    removeNames.add('i');
    if (spec.italic) replacement.set('i', '<i/>');
  }
  if (spec.underline !== undefined) {
    removeNames.add('u');
    if (spec.underline) replacement.set('u', '<u/>');
  }
  if (spec.strike !== undefined) {
    removeNames.add('strike');
    if (spec.strike) replacement.set('strike', '<strike/>');
  }
  if (spec.fontSize !== undefined) {
    removeNames.add('sz');
    replacement.set('sz', `<sz val="${spec.fontSize}"/>`);
  }
  if (spec.fontColor !== undefined) {
    removeNames.add('color');
    replacement.set('color', `<color rgb="FF${spec.fontColor}"/>`);
  }
  if (spec.fontName !== undefined) {
    removeNames.add('name');
    replacement.set('name', `<name val="${xmlEscape(spec.fontName)}"/>`);
  }
  const entries: Array<{ xml: string; order: number; seq: number }> = [];
  baseTags.forEach((tag, index) => {
    const name = /^<\/?\s*([A-Za-z0-9_:]+)/.exec(tag)?.[1] ?? '';
    if (!name || tag.startsWith('</') || removeNames.has(name)) return;
    entries.push({
      xml: tag,
      order: FONT_CHILD_ORDER.includes(name)
        ? FONT_CHILD_ORDER.indexOf(name)
        : 99,
      seq: index,
    });
  });
  let seq = baseTags.length;
  for (const [name, xml] of replacement) {
    entries.push({
      xml,
      order: FONT_CHILD_ORDER.indexOf(name),
      seq: seq++,
    });
  }
  entries.sort((a, b) => a.order - b.order || a.seq - b.seq);
  if (entries.length === 0) return '<font/>';
  return `<font>${entries.map((entry) => entry.xml).join('')}</font>`;
}

function buildSolidFillXml(hex: string): string {
  return `<fill><patternFill patternType="solid"><fgColor rgb="FF${hex}"/><bgColor indexed="64"/></patternFill></fill>`;
}

function buildBorderXml(
  style: Exclude<BorderStyle, 'none'>,
  color: string
): string {
  const edge = (side: string) =>
    `<${side} style="${style}"><color rgb="FF${color}"/></${side}>`;
  return `<border>${edge('left')}${edge('right')}${edge('top')}${edge('bottom')}<diagonal/></border>`;
}

function ensureBorder(state: StylesState, borderXml: string): number {
  const existing = state.borders.indexOf(borderXml);
  if (existing >= 0) return existing;
  state.borders.push(borderXml);
  state.bordersChanged = true;
  return state.borders.length - 1;
}

function initStylesState(
  stylesXml: string,
  spec: XlsxCellFormatSpec
): StylesState {
  const fontsBlock = findBlock(stylesXml, 'fonts');
  if (!fontsBlock) throw new Error('xl/styles.xml 缺少 fonts 节点');
  const fillsBlock = findBlock(stylesXml, 'fills');
  if (!fillsBlock) throw new Error('xl/styles.xml 缺少 fills 节点');
  const xfsBlock = findBlock(stylesXml, 'cellXfs');
  if (!xfsBlock) throw new Error('xl/styles.xml 缺少 cellXfs 节点');
  const bordersBlock = findBlock(stylesXml, 'borders');
  if (!bordersBlock) throw new Error('xl/styles.xml 缺少 borders 节点');
  const numFmtsBlock = findBlock(stylesXml, 'numFmts');
  return {
    xml: stylesXml,
    fonts: parseChildElements(fontsBlock.inner, 'font'),
    fills: parseChildElements(fillsBlock.inner, 'fill'),
    xfs: parseChildElements(xfsBlock.inner, 'xf'),
    numFmts: numFmtsBlock
      ? parseChildElements(numFmtsBlock.inner, 'numFmt')
      : [],
    borders: parseChildElements(bordersBlock.inner, 'border'),
    fontsChanged: false,
    fillsChanged: false,
    xfsChanged: false,
    numFmtsChanged: false,
    bordersChanged: false,
    derivedByOld: new Map(),
    spec,
  };
}

function ensureFont(state: StylesState, fontXml: string): number {
  const existing = state.fonts.indexOf(fontXml);
  if (existing >= 0) return existing;
  state.fonts.push(fontXml);
  state.fontsChanged = true;
  return state.fonts.length - 1;
}

function ensureFill(state: StylesState, fillXml: string): number {
  const existing = state.fills.indexOf(fillXml);
  if (existing >= 0) return existing;
  state.fills.push(fillXml);
  state.fillsChanged = true;
  return state.fills.length - 1;
}

function ensureNumFmt(state: StylesState, formatCode: string): number {
  let maxId = 163;
  for (const entry of state.numFmts) {
    const id = Number(getXmlAttr(entry, 'numFmtId'));
    if (Number.isFinite(id) && id > maxId) maxId = id;
    if (getXmlAttr(entry, 'formatCode') === formatCode) {
      if (Number.isInteger(id) && id >= 0) return id;
    }
  }
  const id = maxId + 1;
  state.numFmts.push(
    `<numFmt numFmtId="${id}" formatCode="${xmlEscape(formatCode)}"/>`
  );
  state.numFmtsChanged = true;
  return id;
}

function buildAlignmentTag(
  baseInner: string,
  spec: XlsxCellFormatSpec
): string | null {
  if (
    spec.horizontal === undefined &&
    spec.vertical === undefined &&
    spec.wrapText === undefined &&
    spec.textRotation === undefined &&
    spec.indent === undefined &&
    spec.shrinkToFit === undefined
  ) {
    return null;
  }
  let tag = /<alignment\b[^>]*\/?>/.exec(baseInner)?.[0] ?? '<alignment/>';
  if (!/\/\s*>$/.test(tag)) tag = tag.replace(/>$/, '/>');
  if (spec.horizontal !== undefined) {
    tag = setXmlAttr(tag, 'horizontal', spec.horizontal);
  }
  if (spec.vertical !== undefined) {
    tag = setXmlAttr(tag, 'vertical', spec.vertical);
  }
  if (spec.wrapText !== undefined) {
    tag = spec.wrapText
      ? setXmlAttr(tag, 'wrapText', '1')
      : removeXmlAttr(tag, 'wrapText');
  }
  if (spec.textRotation !== undefined) {
    tag = setXmlAttr(tag, 'textRotation', String(spec.textRotation));
  }
  if (spec.indent !== undefined) {
    tag = setXmlAttr(tag, 'indent', String(spec.indent));
  }
  if (spec.shrinkToFit !== undefined) {
    tag = spec.shrinkToFit
      ? setXmlAttr(tag, 'shrinkToFit', '1')
      : removeXmlAttr(tag, 'shrinkToFit');
  }
  return tag;
}

function deriveXf(state: StylesState, oldStyleIndex: number): number {
  const cached = state.derivedByOld.get(oldStyleIndex);
  if (cached !== undefined) return cached;
  const baseIndex =
    Number.isInteger(oldStyleIndex) &&
    oldStyleIndex >= 0 &&
    oldStyleIndex < state.xfs.length
      ? oldStyleIndex
      : 0;
  const baseXf =
    state.xfs[baseIndex] ??
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
  const openMatch = /^<xf\b[^>]*>/.exec(baseXf);
  let openTag = openMatch?.[0] ?? '<xf/>';
  const baseSelfClosing = /\/\s*>$/.test(openTag);
  let inner = baseSelfClosing
    ? ''
    : baseXf.slice(openTag.length, baseXf.lastIndexOf('</xf>'));
  const spec = state.spec;
  if (hasFontSpec(spec)) {
    const baseFontId = Number(getXmlAttr(openTag, 'fontId') ?? '0');
    const baseFont =
      state.fonts[
        Number.isInteger(baseFontId) && baseFontId >= 0 ? baseFontId : 0
      ];
    const fontId = ensureFont(state, buildFontXml(baseFont, spec));
    openTag = setXmlAttr(openTag, 'fontId', String(fontId));
    openTag = setXmlAttr(openTag, 'applyFont', '1');
  }
  if (spec.fillColor !== undefined) {
    const fillId = ensureFill(state, buildSolidFillXml(spec.fillColor));
    openTag = setXmlAttr(openTag, 'fillId', String(fillId));
    openTag = setXmlAttr(openTag, 'applyFill', '1');
  }
  if (spec.numberFormat !== undefined) {
    const numFmtId = ensureNumFmt(state, spec.numberFormat);
    openTag = setXmlAttr(openTag, 'numFmtId', String(numFmtId));
    openTag = setXmlAttr(openTag, 'applyNumberFormat', '1');
  }
  if (spec.borderStyle !== undefined) {
    const borderXml =
      spec.borderStyle === 'none'
        ? '<border><left/><right/><top/><bottom/><diagonal/></border>'
        : buildBorderXml(spec.borderStyle, spec.borderColor ?? '000000');
    const borderId = ensureBorder(state, borderXml);
    openTag = setXmlAttr(openTag, 'borderId', String(borderId));
    openTag = setXmlAttr(openTag, 'applyBorder', '1');
  }
  const alignmentTag = buildAlignmentTag(inner, spec);
  let protectionTag: string | null = null;
  if (spec.locked !== undefined || spec.formulaHidden !== undefined) {
    const existingProtection = /<protection\b[^>]*?\/?>/.exec(inner)?.[0];
    const lockedValue =
      spec.locked !== undefined
        ? spec.locked
          ? '1'
          : '0'
        : existingProtection
          ? getXmlAttr(existingProtection, 'locked')
          : undefined;
    const hiddenValue =
      spec.formulaHidden !== undefined
        ? spec.formulaHidden
          ? '1'
          : '0'
        : existingProtection
          ? getXmlAttr(existingProtection, 'hidden')
          : undefined;
    const attrs: string[] = [];
    if (lockedValue !== undefined) attrs.push(`locked="${lockedValue}"`);
    if (hiddenValue !== undefined) attrs.push(`hidden="${hiddenValue}"`);
    protectionTag = `<protection ${attrs.join(' ')}/>`;
  }
  if (alignmentTag || protectionTag) {
    let rest = inner;
    if (alignmentTag) {
      rest = rest.replace(
        /<alignment\b[^>]*>[\s\S]*?<\/alignment>|<alignment\b[^>]*\/>/,
        ''
      );
    }
    if (protectionTag) {
      rest = rest.replace(
        /<protection\b[^>]*\/>|<protection\b[^>]*>[\s\S]*?<\/protection>/,
        ''
      );
    }
    inner = (alignmentTag ?? '') + (protectionTag ?? '') + rest;
    if (alignmentTag) openTag = setXmlAttr(openTag, 'applyAlignment', '1');
    if (protectionTag) openTag = setXmlAttr(openTag, 'applyProtection', '1');
  }
  let newXf: string;
  if (inner.trim() === '') {
    newXf = /\/\s*>$/.test(openTag) ? openTag : openTag.replace(/>$/, '/>');
  } else {
    const pairedOpen = /\/\s*>$/.test(openTag)
      ? openTag.replace(/\/\s*>$/, '>')
      : openTag;
    newXf = `${pairedOpen}${inner}</xf>`;
  }
  const existing = state.xfs.indexOf(newXf);
  if (existing >= 0) {
    state.derivedByOld.set(oldStyleIndex, existing);
    return existing;
  }
  const newIndex = state.xfs.length;
  state.xfs.push(newXf);
  state.xfsChanged = true;
  state.derivedByOld.set(oldStyleIndex, newIndex);
  return newIndex;
}

function finalizeStylesXml(state: StylesState): string {
  let xml = state.xml;
  const applyBlock = (
    tagName: string,
    items: string[],
    changed: boolean,
    insertBeforeTag?: string
  ): void => {
    if (!changed) return;
    const block = findBlock(xml, tagName);
    const openTemplate = block?.openTag ?? `<${tagName} count="0"/>`;
    const newBlock = buildBlock(
      tagName,
      openTemplate,
      items.join(''),
      items.length
    );
    if (block) {
      xml =
        xml.slice(0, block.index) +
        newBlock +
        xml.slice(block.index + block.full.length);
      return;
    }
    const before = insertBeforeTag ? findBlock(xml, insertBeforeTag) : null;
    const at = before ? before.index : xml.lastIndexOf('</styleSheet>');
    if (at < 0) throw new Error('xl/styles.xml 缺少 styleSheet 结束标签');
    xml = xml.slice(0, at) + newBlock + xml.slice(at);
  };
  applyBlock('numFmts', state.numFmts, state.numFmtsChanged, 'fonts');
  applyBlock('fonts', state.fonts, state.fontsChanged);
  applyBlock('fills', state.fills, state.fillsChanged);
  applyBlock('borders', state.borders, state.bordersChanged);
  applyBlock('cellXfs', state.xfs, state.xfsChanged);
  return xml;
}

interface CellMatch {
  start: number;
  end: number;
  raw: string;
  col: number;
  openTag: string;
}

interface RowMatch {
  start: number;
  end: number;
  raw: string;
  row: number;
}

function cellColumnIndex(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1];
  if (!letters) return 0;
  const index = columnNameToIndex(letters);
  return Number.isFinite(index) ? index : 0;
}

function parseRowMatches(inner: string): RowMatch[] {
  const rows: RowMatch[] = [];
  const re = /<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inner))) {
    const raw = match[0];
    const open = /^<row\b[^>]*>/.exec(raw)?.[0] ?? raw;
    const row = Number(getXmlAttr(open, 'r'));
    if (!Number.isInteger(row) || row < 1) continue;
    rows.push({
      start: match.index,
      end: match.index + raw.length,
      raw,
      row,
    });
  }
  return rows;
}

function parseCellMatches(inner: string): CellMatch[] {
  const cells: CellMatch[] = [];
  const re = /<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inner))) {
    const raw = match[0];
    const openTag = /^<c\b[^>]*>/.exec(raw)?.[0] ?? raw;
    const ref = getXmlAttr(openTag, 'r') ?? '';
    const col = cellColumnIndex(ref);
    if (col < 1) continue;
    cells.push({
      start: match.index,
      end: match.index + raw.length,
      raw,
      col,
      openTag,
    });
  }
  return cells;
}

function applyFormatToSheet(
  sheetXml: string,
  range: { r1: number; c1: number; r2: number; c2: number },
  deriveStyle: (oldStyle: number) => number
): string {
  const sheetDataPattern =
    /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/;
  const block = sheetDataPattern.exec(sheetXml);
  if (!block) throw new Error('xlsx 工作表缺少 sheetData 节点');
  let openTag: string;
  let inner: string;
  const closeTag = '</sheetData>';
  if (/^<sheetData\b[^>]*\/\s*>$/.test(block[0])) {
    openTag = block[0].replace(/\/\s*>$/, '>');
    inner = '';
  } else {
    openTag = /^<sheetData\b[^>]*>/.exec(block[0])![0];
    inner = block[0].slice(openTag.length, block[0].length - closeTag.length);
  }
  const rows = parseRowMatches(inner);
  const existingRows = new Set(rows.map((row) => row.row));
  const missingRows: number[] = [];
  for (let r = range.r1; r <= range.r2; r++) {
    if (!existingRows.has(r)) missingRows.push(r);
  }
  const styleCache = new Map<number, number>();
  const getStyle = (oldStyle: number): number => {
    const cached = styleCache.get(oldStyle);
    if (cached !== undefined) return cached;
    const derived = deriveStyle(oldStyle);
    styleCache.set(oldStyle, derived);
    return derived;
  };
  const styleForNewCell = (): number => getStyle(0);

  const rewriteTargetRow = (rowRaw: string): string => {
    const selfClosing = /^<row\b[^>]*\/\s*>$/.test(rowRaw);
    const rowOpen = /^<row\b[^>]*>/.exec(rowRaw)?.[0] ?? rowRaw;
    const rowClose = '</row>';
    const rowInner = selfClosing
      ? ''
      : rowRaw.slice(rowOpen.length, rowRaw.lastIndexOf(rowClose));
    const cells = parseCellMatches(rowInner);
    const existingCols = new Set(cells.map((cell) => cell.col));
    const missingCols: number[] = [];
    for (let c = range.c1; c <= range.c2; c++) {
      if (!existingCols.has(c)) missingCols.push(c);
    }
    let out = '';
    let cursor = 0;
    let missingIndex = 0;
    const emitMissingBefore = (col: number, rowNumber: number): void => {
      while (
        missingIndex < missingCols.length &&
        missingCols[missingIndex]! < col
      ) {
        const targetCol = missingCols[missingIndex]!;
        missingIndex += 1;
        const ref = `${columnIndexToName(targetCol)}${rowNumber}`;
        out += `<c r="${ref}" s="${styleForNewCell()}"/>`;
      }
    };
    const rowNumber = Number(getXmlAttr(rowOpen, 'r'));
    for (const cell of cells) {
      out += rowInner.slice(cursor, cell.start);
      emitMissingBefore(cell.col, rowNumber);
      let raw = cell.raw;
      if (cell.col >= range.c1 && cell.col <= range.c2) {
        const oldStyleAttr = getXmlAttr(cell.openTag, 's');
        const oldStyle =
          oldStyleAttr !== undefined && oldStyleAttr.trim() !== ''
            ? Number(oldStyleAttr)
            : 0;
        const newStyle = getStyle(
          Number.isInteger(oldStyle) && oldStyle >= 0 ? oldStyle : 0
        );
        const newOpen = setXmlAttr(cell.openTag, 's', String(newStyle));
        raw = newOpen + cell.raw.slice(cell.openTag.length);
      }
      out += raw;
      cursor = cell.end;
    }
    out += rowInner.slice(cursor);
    emitMissingBefore(range.c2 + 1, rowNumber);
    if (selfClosing) {
      const open = rowOpen.replace(/\/\s*>$/, '>');
      return `${open}${out}</row>`;
    }
    return rowOpen + out + rowClose;
  };

  const buildMissingRow = (rowNumber: number): string => {
    const cells: string[] = [];
    for (let c = range.c1; c <= range.c2; c++) {
      const ref = `${columnIndexToName(c)}${rowNumber}`;
      cells.push(`<c r="${ref}" s="${styleForNewCell()}"/>`);
    }
    return `<row r="${rowNumber}">${cells.join('')}</row>`;
  };

  let out = '';
  let cursor = 0;
  let missingRowIndex = 0;
  const emitMissingRowsBefore = (rowNumber: number): void => {
    while (
      missingRowIndex < missingRows.length &&
      missingRows[missingRowIndex]! < rowNumber
    ) {
      out += buildMissingRow(missingRows[missingRowIndex]!);
      missingRowIndex += 1;
    }
  };
  for (const row of rows) {
    out += inner.slice(cursor, row.start);
    emitMissingRowsBefore(row.row);
    if (row.row >= range.r1 && row.row <= range.r2) {
      out += rewriteTargetRow(row.raw);
    } else {
      out += row.raw;
    }
    cursor = row.end;
  }
  out += inner.slice(cursor);
  emitMissingRowsBefore(Number.POSITIVE_INFINITY);
  return (
    sheetXml.slice(0, block.index) +
    openTag +
    out +
    closeTag +
    sheetXml.slice(block.index + block[0].length)
  );
}

export function formatXlsxCells(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSpreadsheetFormattingOutcome {
  try {
    const parsed = parseFormatSpec(props);
    if (!parsed.ok) return parsed;
    const spec = parsed.spec;
    const rangeResult = parseA1Range(props.range);
    if (!rangeResult.ok) return rangeResult;
    const range = rangeResult.range;
    const cellCount = (range.r2 - range.r1 + 1) * (range.c2 - range.c1 + 1);
    if (cellCount > MAX_FORMAT_CELLS) {
      return {
        ok: false,
        reason: `format_cells 区域包含 ${cellCount} 个单元格，超过单次上限 ${MAX_FORMAT_CELLS}`,
      };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    if (!names.includes('xl/styles.xml')) {
      return { ok: false, reason: 'xlsx 缺少样式表 xl/styles.xml' };
    }
    const stylesState = initStylesState(zip.readText('xl/styles.xml'), spec);
    const sheetXml = zip.readText(resolved.partPath);
    const nextSheet = applyFormatToSheet(sheetXml, range, (oldStyle) =>
      deriveXf(stylesState, oldStyle)
    );
    const nextStyles = finalizeStylesXml(stylesState);
    const out = mutateZipEntries(buffer, {
      replacements: new Map([
        [resolved.partPath, Buffer.from(nextSheet, 'utf8')],
        ['xl/styles.xml', Buffer.from(nextStyles, 'utf8')],
      ]),
    });
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」区域 ${range.normalized} 已设置单元格格式（${Object.keys(spec).join(', ')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置单元格格式失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
