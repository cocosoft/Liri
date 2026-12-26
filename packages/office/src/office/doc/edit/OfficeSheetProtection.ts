/**
 * xlsx 工作表保护（原生 OOXML，2026-12-25 二十六批）：
 * - op=set_sheet_protection props { sheet?: string, protected: boolean }
 * - 保护时写入/启用 worksheet 的 sheetProtection（sheet="1" objects="0" scenarios="0"）；
 *   取消保护时移除 sheetProtection，保留其它属性并按 OOXML 顺序插入。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { parseSheetNameProp } from './OfficeSheetLayoutEdit';
import { rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficeSheetProtectionOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const SHEET_PROTECTION_PATTERN =
  /<sheetProtection\b[^>]*\/>|<sheetProtection\b[^>]*>[\s\S]*?<\/sheetProtection>/;
const AFTER_SHEET_PROTECTION_TAG =
  /<(?:protectedRanges|scenarios|autoFilter|sortState|dataConsolidate|customSheetViews|mergeCells|phoneticPr|conditionalFormatting|dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;

export function setXlsxSheetProtection(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetProtectionOutcome {
  try {
    if (typeof props.protected !== 'boolean') {
      return { ok: false, reason: 'protected 必须是布尔值' };
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    let sheetXml = zip.readText(resolved.partPath);
    const existing = SHEET_PROTECTION_PATTERN.exec(sheetXml);

    if (!props.protected) {
      if (!existing) {
        return {
          ok: true,
          buffer,
          summary: `工作表「${resolved.sheetName}」已处于未保护状态（原生回退）`,
        };
      }
      sheetXml =
        sheetXml.slice(0, existing.index) +
        sheetXml.slice(existing.index + existing[0].length);
    } else if (existing) {
      const open =
        /^<sheetProtection\b[^>]*>/.exec(existing[0])?.[0] ??
        '<sheetProtection/>';
      let tag = /\/\s*>$/.test(open) ? open : open.replace(/>$/, '/>');
      tag = setXmlAttr(tag, 'sheet', '1');
      sheetXml =
        sheetXml.slice(0, existing.index) +
        tag +
        sheetXml.slice(existing.index + existing[0].length);
    } else {
      const tag = '<sheetProtection sheet="1" objects="0" scenarios="0"/>';
      const anchor = AFTER_SHEET_PROTECTION_TAG.exec(sheetXml);
      let insertAt = anchor?.index;
      if (insertAt === undefined) {
        const closeIndex = sheetXml.lastIndexOf('</worksheet>');
        if (closeIndex < 0) {
          return { ok: false, reason: 'xlsx 工作表缺少 worksheet 根节点' };
        }
        insertAt = closeIndex;
      }
      sheetXml = sheetXml.slice(0, insertAt) + tag + sheetXml.slice(insertAt);
    }

    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(sheetXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: props.protected
        ? `工作表「${resolved.sheetName}」已保护（原生回退）`
        : `工作表「${resolved.sheetName}」已取消保护（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置工作表保护失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
