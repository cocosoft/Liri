/**
 * xlsx 工作表视图（原生 OOXML，2026-12-25 二十一批）：
 * - op=set_sheet_view props { sheet?: string, show_gridlines?: boolean, zoom?: number }
 * - 更新 worksheet 的 sheetViews/sheetView 属性 showGridLines 与 zoomScale（10–400）；
 * - 缺 sheetViews 时按 OOXML 顺序创建，保留已有 pane/selection 等子节点。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { parseSheetNameProp } from './OfficeSheetLayoutEdit';
import { rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficeSheetViewOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function parseZoom(
  raw: unknown
): { ok: true; value: number } | { ok: false; reason: string } {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(value) || value < 10 || value > 400) {
    return { ok: false, reason: 'zoom 必须是 10–400 的整数（百分比）' };
  }
  return { ok: true, value };
}

function applySheetViewAttrs(
  openTag: string,
  showGridLines: boolean | undefined,
  zoom: number | undefined
): string {
  let next = openTag;
  if (showGridLines !== undefined) {
    next = setXmlAttr(next, 'showGridLines', showGridLines ? '1' : '0');
  }
  if (zoom !== undefined) {
    next = setXmlAttr(next, 'zoomScale', String(zoom));
  }
  return next;
}

const SHEET_VIEWS_PATTERN =
  /<sheetViews\b[^>]*\/>|<sheetViews\b[^>]*>[\s\S]*?<\/sheetViews>/;
const SHEET_VIEW_PATTERN =
  /<sheetView\b[^>]*\/>|<sheetView\b[^>]*>[\s\S]*?<\/sheetView>/;
const AFTER_SHEET_VIEWS_PATTERN =
  /<(?:sheetFormatPr|cols|sheetData|sheetCalcPr|sheetProtection|protectedRanges|scenarios|autoFilter|sortState|dataConsolidate|customSheetViews|mergeCells|phoneticPr|conditionalFormatting|dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;

function updateSheetViews(
  sheetXml: string,
  showGridLines: boolean | undefined,
  zoom: number | undefined
): { ok: true; xml: string } | { ok: false; reason: string } {
  const existingViews = SHEET_VIEWS_PATTERN.exec(sheetXml);
  if (!existingViews) {
    const viewTag = applySheetViewAttrs(
      '<sheetView workbookViewId="0"/>',
      showGridLines,
      zoom
    );
    const sheetViewsXml = `<sheetViews>${viewTag}</sheetViews>`;
    const nextTag = AFTER_SHEET_VIEWS_PATTERN.exec(sheetXml);
    let insertAt = nextTag?.index;
    if (insertAt === undefined) {
      const closeIndex = sheetXml.lastIndexOf('</worksheet>');
      if (closeIndex < 0) {
        return { ok: false, reason: 'xlsx 工作表缺少 worksheet 根节点' };
      }
      insertAt = closeIndex;
    }
    return {
      ok: true,
      xml:
        sheetXml.slice(0, insertAt) + sheetViewsXml + sheetXml.slice(insertAt),
    };
  }

  const viewsFull = existingViews[0];
  let nextViews: string;
  if (/^<sheetViews\b[^>]*\/\s*>$/.test(viewsFull)) {
    const viewTag = applySheetViewAttrs(
      '<sheetView workbookViewId="0"/>',
      showGridLines,
      zoom
    );
    nextViews = `<sheetViews>${viewTag}</sheetViews>`;
  } else {
    const existingView = SHEET_VIEW_PATTERN.exec(viewsFull);
    if (existingView) {
      const full = existingView[0];
      const openEnd = full.indexOf('>') + 1;
      const openTag = full.slice(0, openEnd);
      const updatedOpen = applySheetViewAttrs(openTag, showGridLines, zoom);
      const updatedFull = updatedOpen + full.slice(openEnd);
      nextViews = viewsFull.replace(full, updatedFull);
    } else {
      const closeIndex = viewsFull.lastIndexOf('</sheetViews>');
      if (closeIndex < 0) {
        return { ok: false, reason: 'worksheet 的 sheetViews 缺少闭合标签' };
      }
      const viewTag = applySheetViewAttrs(
        '<sheetView workbookViewId="0"/>',
        showGridLines,
        zoom
      );
      nextViews =
        viewsFull.slice(0, closeIndex) + viewTag + viewsFull.slice(closeIndex);
    }
  }
  return {
    ok: true,
    xml:
      sheetXml.slice(0, existingViews.index) +
      nextViews +
      sheetXml.slice(existingViews.index + viewsFull.length),
  };
}

export function setXlsxSheetView(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetViewOutcome {
  try {
    let showGridLines: boolean | undefined;
    let zoom: number | undefined;
    if (props.show_gridlines !== undefined) {
      if (typeof props.show_gridlines !== 'boolean') {
        return { ok: false, reason: 'show_gridlines 必须是布尔值' };
      }
      showGridLines = props.show_gridlines;
    }
    if (props.zoom !== undefined) {
      const parsed = parseZoom(props.zoom);
      if (!parsed.ok) return parsed;
      zoom = parsed.value;
    }
    if (showGridLines === undefined && zoom === undefined) {
      return {
        ok: false,
        reason: 'set_sheet_view 至少需要提供 show_gridlines 或 zoom',
      };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const updated = updateSheetViews(sheetXml, showGridLines, zoom);
    if (!updated.ok) return updated;
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(updated.xml, 'utf8')]])
    );
    const changes: string[] = [];
    if (showGridLines !== undefined) {
      changes.push(showGridLines ? '显示网格线' : '隐藏网格线');
    }
    if (zoom !== undefined) changes.push(`缩放 ${zoom}%`);
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」视图已更新（${changes.join('、')}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置工作表视图失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
