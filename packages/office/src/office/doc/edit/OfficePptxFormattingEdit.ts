/**
 * pptx 形状文本格式（原生 OOXML，2026-12-25 六批）：
 * - op=format_shape path=/slide[N]/shape[M]
 * - 支持 bold / italic / underline / font_size / color / font_name / alignment。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  findDirectChildTagRanges,
  resolvePptxSlidePath,
} from './NativeOfficeEdit';
import { removeChildTags, upsertChildInner } from './OfficeTextFormattingEdit';
import {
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
  fontSizeHundredths?: number;
  color?: string;
  fontName?: string;
  alignment?: PptxAlignment;
}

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

function parseFormatSpec(
  props: Record<string, unknown>
): { ok: true; spec: PptxShapeFormatSpec } | { ok: false; reason: string } {
  const spec: PptxShapeFormatSpec = {};
  let any = false;
  for (const key of ['bold', 'italic', 'underline'] as const) {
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
  if (!any) {
    return {
      ok: false,
      reason:
        'format_shape 至少需要提供 bold / italic / underline / font_size / color / font_name / alignment 之一',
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
    const txBodyRe = /<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/;
    const txBodyMatch = txBodyRe.exec(shapeXml);
    if (!txBodyMatch) {
      return {
        ok: false,
        reason: `形状 /slide[${slideIndex}]/shape[${shapeIndex}] 缺少可编辑文本主体 p:txBody`,
      };
    }
    const originalTxBody = txBodyMatch[0];
    const hasTextFormat =
      spec.bold !== undefined ||
      spec.italic !== undefined ||
      spec.underline !== undefined ||
      spec.fontSizeHundredths !== undefined ||
      spec.color !== undefined ||
      spec.fontName !== undefined;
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
    const updatedShape =
      shapeXml.slice(0, txBodyMatch.index) +
      nextTxBody +
      shapeXml.slice(txBodyMatch.index + originalTxBody.length);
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
      summary: `pptx 形状 /slide[${slideIndex}]/shape[${shapeIndex}] 文本格式已更新（${fields.join(', ')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `形状文本格式设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
