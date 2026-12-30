/**
 * xlsx 工作表页面设置（原生 OOXML，2026-12-25 二十二批）：
 * - op=set_sheet_page_setup props { sheet?, orientation?, paper_size?,
 *   margin_top?, margin_bottom?, margin_left?, margin_right?, margin_header?, margin_footer?（cm）,
 *   scale?, fit_to_width?, fit_to_height?, header?, footer?,
 *   print_gridlines?, center_horizontally?, center_vertically? }
 * - 更新/创建 worksheet 的 pageMargins（英寸）、pageSetup（orientation/paperSize/
 *   fitToWidth/fitToHeight）与 headerFooter（oddHeader/oddFooter），保留既有其他属性
 *   并按 OOXML 顺序插入；fit_* 同时确保 sheetPr/pageSetUpPr@fitToPage="1"。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { parseSheetNameProp } from './OfficeSheetLayoutEdit';
import { removeChildTags, upsertChildInner } from './OfficeTextFormattingEdit';
import { rewriteZipEntries, setXmlAttr, xmlEscape } from './ooxmlXml';

export type OfficeSheetPageSetupOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const PAPER_SIZE_CODES: Record<string, number> = {
  a3: 8,
  a4: 9,
  a5: 11,
  letter: 1,
  legal: 5,
};

const PAPER_SIZE_LABELS: Record<string, string> = {
  a3: 'A3',
  a4: 'A4',
  a5: 'A5',
  letter: 'Letter',
  legal: 'Legal',
};

const PAGE_MARGINS_PATTERN =
  /<pageMargins\b[^>]*\/>|<pageMargins\b[^>]*>[\s\S]*?<\/pageMargins>/;
const PAGE_SETUP_PATTERN =
  /<pageSetup\b[^>]*\/>|<pageSetup\b[^>]*>[\s\S]*?<\/pageSetup>/;
const AFTER_PAGE_MARGINS_TAG =
  /<(?:pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;
const AFTER_PAGE_SETUP_TAG =
  /<(?:headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;
const HEADER_FOOTER_PATTERN =
  /<headerFooter\b[^>]*\/>|<headerFooter\b[^>]*>[\s\S]*?<\/headerFooter>/;
const AFTER_HEADER_FOOTER_TAG =
  /<(?:rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;
const PRINT_OPTIONS_PATTERN =
  /<printOptions\b[^>]*\/>|<printOptions\b[^>]*>[\s\S]*?<\/printOptions>/;
const AFTER_PRINT_OPTIONS_TAG =
  /<(?:pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;
const HEADER_FOOTER_ORDER = [
  'oddHeader',
  'oddFooter',
  'evenHeader',
  'evenFooter',
  'firstHeader',
  'firstFooter',
];

type MarginSide = 'top' | 'bottom' | 'left' | 'right' | 'header' | 'footer';

function parseMarginCm(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(value) || value < 0 || value > 10) {
    return { ok: false, reason: `${key} 必须是 0–10 的数值（cm）` };
  }
  return { ok: true, value };
}

function parseFitPages(
  raw: unknown,
  key: string
): { ok: true; value: number } | { ok: false; reason: string } {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(value) || value < 0 || value > 32767) {
    return { ok: false, reason: `${key} 必须是 0–32767 的整数（页数）` };
  }
  return { ok: true, value };
}

function ensureFitToPage(
  sheetXml: string
): { ok: true; xml: string } | { ok: false; reason: string } {
  const pageSetUpPr = '<pageSetUpPr fitToPage="1"/>';
  const sheetPrPattern =
    /<sheetPr\b[^>]*\/>|<sheetPr\b[^>]*>[\s\S]*?<\/sheetPr>/;
  const existing = sheetPrPattern.exec(sheetXml);
  if (existing) {
    const full = existing[0];
    if (/^<sheetPr\b[^>]*\/\s*>$/.test(full)) {
      const open = full.replace(/\/\s*>$/, '>');
      return {
        ok: true,
        xml:
          sheetXml.slice(0, existing.index) +
          `${open}${pageSetUpPr}</sheetPr>` +
          sheetXml.slice(existing.index + full.length),
      };
    }
    const open = /^<sheetPr\b[^>]*>/.exec(full)?.[0] ?? '<sheetPr>';
    const inner = full.slice(open.length, full.lastIndexOf('</sheetPr>'));
    const pagePrPattern =
      /<pageSetUpPr\b[^>]*\/>|<pageSetUpPr\b[^>]*>[\s\S]*?<\/pageSetUpPr>/;
    const pageMatch = pagePrPattern.exec(inner);
    let newInner: string;
    if (pageMatch) {
      const fullPage = pageMatch[0];
      const openEnd = fullPage.indexOf('>') + 1;
      const updatedOpen = setXmlAttr(
        fullPage.slice(0, openEnd),
        'fitToPage',
        '1'
      );
      newInner =
        inner.slice(0, pageMatch.index) +
        updatedOpen +
        fullPage.slice(openEnd) +
        inner.slice(pageMatch.index + fullPage.length);
    } else {
      const extIndex = inner.search(/<extLst\b/);
      newInner =
        extIndex >= 0
          ? inner.slice(0, extIndex) + pageSetUpPr + inner.slice(extIndex)
          : inner + pageSetUpPr;
    }
    return {
      ok: true,
      xml:
        sheetXml.slice(0, existing.index) +
        open +
        newInner +
        '</sheetPr>' +
        sheetXml.slice(existing.index + full.length),
    };
  }
  const wsOpen = /<worksheet\b[^>]*>/.exec(sheetXml);
  if (!wsOpen) {
    return { ok: false, reason: 'xlsx 工作表缺少 worksheet 根节点' };
  }
  const insertAt = wsOpen.index + wsOpen[0].length;
  return {
    ok: true,
    xml:
      sheetXml.slice(0, insertAt) +
      `<sheetPr>${pageSetUpPr}</sheetPr>` +
      sheetXml.slice(insertAt),
  };
}

function cmToInchesAttr(cm: number): string {
  return String(Number((cm / 2.54).toFixed(3)));
}

function selfClosingOpenTag(full: string, tagName: string): string {
  const open =
    new RegExp(`^<${tagName}\\b[^>]*>`).exec(full)?.[0] ?? `<${tagName}>`;
  return /\/\s*>$/.test(open) ? open : open.replace(/>$/, '/>');
}

function insertAtAnchor(
  sheetXml: string,
  anchor: RegExp,
  xml: string
): { ok: true; xml: string } | { ok: false; reason: string } {
  const match = anchor.exec(sheetXml);
  let insertAt = match?.index;
  if (insertAt === undefined) {
    const closeIndex = sheetXml.lastIndexOf('</worksheet>');
    if (closeIndex < 0) {
      return { ok: false, reason: 'xlsx 工作表缺少 worksheet 根节点' };
    }
    insertAt = closeIndex;
  }
  return {
    ok: true,
    xml: sheetXml.slice(0, insertAt) + xml + sheetXml.slice(insertAt),
  };
}

export function setXlsxSheetPageSetup(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetPageSetupOutcome {
  try {
    let orientation: 'portrait' | 'landscape' | undefined;
    if (props.orientation !== undefined) {
      if (typeof props.orientation !== 'string') {
        return {
          ok: false,
          reason: 'orientation 必须是 portrait/landscape 字符串',
        };
      }
      const normalized = props.orientation.trim().toLowerCase();
      if (normalized !== 'portrait' && normalized !== 'landscape') {
        return {
          ok: false,
          reason: `orientation 非法：${props.orientation}（支持 portrait/landscape）`,
        };
      }
      orientation = normalized;
    }
    let paperCode: number | undefined;
    let paperLabel: string | undefined;
    if (props.paper_size !== undefined) {
      if (typeof props.paper_size !== 'string') {
        return {
          ok: false,
          reason: 'paper_size 必须是 A3/A4/A5/Letter/Legal 字符串',
        };
      }
      const key = props.paper_size.trim().toLowerCase();
      if (!(key in PAPER_SIZE_CODES)) {
        return {
          ok: false,
          reason: `paper_size 非法：${props.paper_size}（支持 A3/A4/A5/Letter/Legal）`,
        };
      }
      paperCode = PAPER_SIZE_CODES[key]!;
      paperLabel = PAPER_SIZE_LABELS[key]!;
    }
    const margins: Partial<Record<MarginSide, number>> = {};
    const marginKeys: Array<[MarginSide, string]> = [
      ['top', 'margin_top'],
      ['bottom', 'margin_bottom'],
      ['left', 'margin_left'],
      ['right', 'margin_right'],
      ['header', 'margin_header'],
      ['footer', 'margin_footer'],
    ];
    for (const [side, key] of marginKeys) {
      if (props[key] === undefined) continue;
      const parsed = parseMarginCm(props[key], key);
      if (!parsed.ok) return parsed;
      margins[side] = parsed.value;
    }
    let fitToWidth: number | undefined;
    let fitToHeight: number | undefined;
    if (props.fit_to_width !== undefined) {
      const parsed = parseFitPages(props.fit_to_width, 'fit_to_width');
      if (!parsed.ok) return parsed;
      fitToWidth = parsed.value;
    }
    if (props.fit_to_height !== undefined) {
      const parsed = parseFitPages(props.fit_to_height, 'fit_to_height');
      if (!parsed.ok) return parsed;
      fitToHeight = parsed.value;
    }
    let header: string | undefined;
    let footer: string | undefined;
    if (props.header !== undefined) {
      if (typeof props.header !== 'string') {
        return { ok: false, reason: 'header 必须是字符串' };
      }
      if (props.header.length > 255) {
        return { ok: false, reason: 'header 长度不能超过 255 字符' };
      }
      header = props.header;
    }
    if (props.footer !== undefined) {
      if (typeof props.footer !== 'string') {
        return { ok: false, reason: 'footer 必须是字符串' };
      }
      if (props.footer.length > 255) {
        return { ok: false, reason: 'footer 长度不能超过 255 字符' };
      }
      footer = props.footer;
    }
    let scale: number | undefined;
    if (props.scale !== undefined) {
      const rawScale = props.scale;
      const value =
        typeof rawScale === 'number'
          ? rawScale
          : typeof rawScale === 'string' && rawScale.trim() !== ''
            ? Number(rawScale.trim())
            : NaN;
      if (!Number.isInteger(value) || value < 10 || value > 400) {
        return {
          ok: false,
          reason: 'scale 必须是 10–400 的整数（缩放百分比）',
        };
      }
      scale = value;
    }
    if (
      scale !== undefined &&
      (fitToWidth !== undefined || fitToHeight !== undefined)
    ) {
      return {
        ok: false,
        reason: 'scale 不能与 fit_to_width / fit_to_height 同时使用',
      };
    }
    let printGridlines: boolean | undefined;
    let centerHorizontally: boolean | undefined;
    let centerVertically: boolean | undefined;
    for (const key of [
      'print_gridlines',
      'center_horizontally',
      'center_vertically',
    ] as const) {
      if (props[key] === undefined) continue;
      if (typeof props[key] !== 'boolean') {
        return { ok: false, reason: `${key} 必须是布尔值` };
      }
      const value = props[key] as boolean;
      if (key === 'print_gridlines') printGridlines = value;
      else if (key === 'center_horizontally') centerHorizontally = value;
      else centerVertically = value;
    }
    const hasPrintOptions =
      printGridlines !== undefined ||
      centerHorizontally !== undefined ||
      centerVertically !== undefined;
    const hasHeaderFooter = header !== undefined || footer !== undefined;
    const hasMargins = Object.keys(margins).length > 0;
    const hasSetup =
      orientation !== undefined ||
      paperCode !== undefined ||
      scale !== undefined ||
      fitToWidth !== undefined ||
      fitToHeight !== undefined;
    if (!hasMargins && !hasSetup && !hasHeaderFooter && !hasPrintOptions) {
      return {
        ok: false,
        reason:
          'set_sheet_page_setup 至少需要提供 orientation / paper_size / margin_*（含 margin_header / margin_footer）/ scale / fit_to_width / fit_to_height / header / footer / print_gridlines / center_horizontally / center_vertically 之一',
      };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    let sheetXml = zip.readText(resolved.partPath);

    if (hasMargins) {
      const existing = PAGE_MARGINS_PATTERN.exec(sheetXml);
      let tag: string;
      if (existing) {
        const full = existing[0];
        tag = selfClosingOpenTag(full, 'pageMargins');
      } else {
        tag =
          '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>';
      }
      for (const [side] of marginKeys) {
        const cm = margins[side];
        if (cm === undefined) continue;
        tag = setXmlAttr(tag, side, cmToInchesAttr(cm));
      }
      if (existing) {
        sheetXml =
          sheetXml.slice(0, existing.index) +
          tag +
          sheetXml.slice(existing.index + existing[0].length);
      } else {
        const inserted = insertAtAnchor(sheetXml, AFTER_PAGE_MARGINS_TAG, tag);
        if (!inserted.ok) return inserted;
        sheetXml = inserted.xml;
      }
    }

    if (hasSetup) {
      const existing = PAGE_SETUP_PATTERN.exec(sheetXml);
      let tag: string;
      if (existing) {
        const full = existing[0];
        tag = selfClosingOpenTag(full, 'pageSetup');
      } else {
        tag = '<pageSetup/>';
      }
      if (orientation !== undefined) {
        tag = setXmlAttr(tag, 'orientation', orientation);
      }
      if (paperCode !== undefined) {
        tag = setXmlAttr(tag, 'paperSize', String(paperCode));
      }
      if (scale !== undefined) {
        tag = setXmlAttr(tag, 'scale', String(scale));
      }
      if (fitToWidth !== undefined) {
        tag = setXmlAttr(tag, 'fitToWidth', String(fitToWidth));
      }
      if (fitToHeight !== undefined) {
        tag = setXmlAttr(tag, 'fitToHeight', String(fitToHeight));
      }
      if (existing) {
        sheetXml =
          sheetXml.slice(0, existing.index) +
          tag +
          sheetXml.slice(existing.index + existing[0].length);
      } else {
        const inserted = insertAtAnchor(sheetXml, AFTER_PAGE_SETUP_TAG, tag);
        if (!inserted.ok) return inserted;
        sheetXml = inserted.xml;
      }
    }

    if (fitToWidth !== undefined || fitToHeight !== undefined) {
      const fit = ensureFitToPage(sheetXml);
      if (!fit.ok) return fit;
      sheetXml = fit.xml;
    }

    if (hasHeaderFooter) {
      const existing = HEADER_FOOTER_PATTERN.exec(sheetXml);
      let open = '<headerFooter>';
      let inner = '';
      if (existing) {
        const full = existing[0];
        open = /^<headerFooter\b[^>]*>/.exec(full)?.[0] ?? '<headerFooter>';
        if (/\/\s*>$/.test(open)) {
          open = open.replace(/\/\s*>$/, '>');
        } else {
          inner = full.slice(open.length, full.lastIndexOf('</headerFooter>'));
        }
      }
      if (header !== undefined) {
        inner =
          header === ''
            ? removeChildTags(inner, 'oddHeader')
            : upsertChildInner(
                inner,
                'oddHeader',
                `<oddHeader>${xmlEscape(header)}</oddHeader>`,
                HEADER_FOOTER_ORDER
              );
      }
      if (footer !== undefined) {
        inner =
          footer === ''
            ? removeChildTags(inner, 'oddFooter')
            : upsertChildInner(
                inner,
                'oddFooter',
                `<oddFooter>${xmlEscape(footer)}</oddFooter>`,
                HEADER_FOOTER_ORDER
              );
      }
      if (inner.trim() === '') {
        if (existing) {
          sheetXml =
            sheetXml.slice(0, existing.index) +
            sheetXml.slice(existing.index + existing[0].length);
        }
      } else {
        const block = `${open}${inner}</headerFooter>`;
        if (existing) {
          sheetXml =
            sheetXml.slice(0, existing.index) +
            block +
            sheetXml.slice(existing.index + existing[0].length);
        } else {
          const inserted = insertAtAnchor(
            sheetXml,
            AFTER_HEADER_FOOTER_TAG,
            block
          );
          if (!inserted.ok) return inserted;
          sheetXml = inserted.xml;
        }
      }
    }

    if (hasPrintOptions) {
      const existing = PRINT_OPTIONS_PATTERN.exec(sheetXml);
      let tag = existing
        ? (/^<printOptions\b[^>]*>/.exec(existing[0])?.[0] ?? '<printOptions/>')
        : '<printOptions/>';
      if (!/\/\s*>$/.test(tag)) tag = tag.replace(/>$/, '/>');
      if (printGridlines !== undefined) {
        tag = setXmlAttr(tag, 'gridLines', printGridlines ? '1' : '0');
      }
      if (centerHorizontally !== undefined) {
        tag = setXmlAttr(
          tag,
          'horizontalCentered',
          centerHorizontally ? '1' : '0'
        );
      }
      if (centerVertically !== undefined) {
        tag = setXmlAttr(tag, 'verticalCentered', centerVertically ? '1' : '0');
      }
      if (existing) {
        sheetXml =
          sheetXml.slice(0, existing.index) +
          tag +
          sheetXml.slice(existing.index + existing[0].length);
      } else {
        const inserted = insertAtAnchor(sheetXml, AFTER_PRINT_OPTIONS_TAG, tag);
        if (!inserted.ok) return inserted;
        sheetXml = inserted.xml;
      }
    }

    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(sheetXml, 'utf8')]])
    );
    const changes: string[] = [];
    if (orientation) {
      changes.push(orientation === 'landscape' ? '横向' : '纵向');
    }
    if (paperLabel) changes.push(paperLabel);
    if (scale !== undefined) changes.push(`缩放 ${scale}%`);
    if (fitToWidth !== undefined) changes.push(`适配宽 ${fitToWidth} 页`);
    if (fitToHeight !== undefined) changes.push(`适配高 ${fitToHeight} 页`);
    if (header !== undefined) changes.push(header ? '页眉' : '清除页眉');
    if (footer !== undefined) changes.push(footer ? '页脚' : '清除页脚');
    if (printGridlines === true) changes.push('打印网格线');
    if (centerHorizontally === true) changes.push('水平居中');
    if (centerVertically === true) changes.push('垂直居中');
    for (const [side, key] of marginKeys) {
      const cm = margins[side];
      if (cm !== undefined) changes.push(`${key} ${cm}cm`);
    }
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」页面设置已更新（${changes.join('、')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置工作表页面设置失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
