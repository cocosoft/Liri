/**
 * xlsx 工作表隐藏/显示（原生 OOXML，2026-12-25 十九批）：
 * - op=set_sheet_visibility props { hidden: boolean, sheet?: string }
 * - 更新 xl/workbook.xml 中 <sheet state="hidden"> 或移除 state；
 * - 禁止隐藏最后一张可见工作表；隐藏当前激活表时切换到第一张可见表。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { parseSheetNameProp } from './OfficeSheetLayoutEdit';
import {
  getXmlAttr,
  removeXmlAttr,
  rewriteZipEntries,
  setXmlAttr,
} from './ooxmlXml';

export type OfficeSheetVisibilityOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

interface SheetTagInfo {
  full: string;
  index: number;
  name: string;
  state: string;
}

function listSheetTags(workbookXml: string): SheetTagInfo[] {
  const result: SheetTagInfo[] = [];
  const re = /<sheet\b[^>]*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(workbookXml))) {
    const full = match[0];
    result.push({
      full,
      index: result.length,
      name: getXmlAttr(full, 'name') ?? '',
      state: getXmlAttr(full, 'state') ?? '',
    });
  }
  return result;
}

export function setXlsxSheetVisibility(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetVisibilityOutcome {
  try {
    if (typeof props.hidden !== 'boolean') {
      return { ok: false, reason: 'hidden 必须是布尔值' };
    }
    const hidden = props.hidden;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;

    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    if (!names.includes('xl/workbook.xml')) {
      return { ok: false, reason: 'xlsx 缺少条目：xl/workbook.xml' };
    }
    const workbookXml = zip.readText('xl/workbook.xml');
    const sheets = listSheetTags(workbookXml);
    if (sheets.length === 0) {
      return { ok: false, reason: 'xlsx 工作簿不包含任何工作表' };
    }
    const targetName = sheetProp.sheetName ?? sheets[0]!.name;
    const target = sheets.find((sheet) => sheet.name === targetName);
    if (!target) {
      return { ok: false, reason: `找不到工作表：${targetName}` };
    }
    const isHidden = target.state === 'hidden' || target.state === 'veryHidden';
    if (hidden && isHidden) {
      return {
        ok: true,
        buffer,
        summary: `工作表「${targetName}」已处于隐藏状态（原生回退）`,
      };
    }
    if (!hidden && !isHidden) {
      return {
        ok: true,
        buffer,
        summary: `工作表「${targetName}」已处于可见状态（原生回退）`,
      };
    }

    const nextSheets = sheets.map((sheet) => {
      if (sheet.index !== target.index) return sheet;
      const tag = hidden
        ? setXmlAttr(sheet.full, 'state', 'hidden')
        : removeXmlAttr(sheet.full, 'state');
      return {
        ...sheet,
        full: tag,
        state: hidden ? 'hidden' : '',
      };
    });
    const visibleIndexes = nextSheets
      .filter((sheet) => !sheet.state)
      .map((sheet) => sheet.index);
    if (visibleIndexes.length === 0) {
      return { ok: false, reason: '不能隐藏最后一张可见工作表' };
    }

    let newWorkbook = workbookXml;
    for (let i = sheets.length - 1; i >= 0; i -= 1) {
      const oldTag = sheets[i]!.full;
      const newTag = nextSheets[i]!.full;
      if (oldTag === newTag) continue;
      const at = newWorkbook.lastIndexOf(oldTag);
      if (at >= 0) {
        newWorkbook =
          newWorkbook.slice(0, at) +
          newTag +
          newWorkbook.slice(at + oldTag.length);
      }
    }

    if (hidden) {
      const activeTagMatch = /<workbookView\b[^>]*>/.exec(newWorkbook);
      if (activeTagMatch) {
        const activeRaw = getXmlAttr(activeTagMatch[0], 'activeTab');
        const active = activeRaw === undefined ? 0 : Number(activeRaw);
        const activeValid =
          Number.isInteger(active) &&
          active >= 0 &&
          active < nextSheets.length &&
          !nextSheets[active]!.state;
        if (!activeValid) {
          const fallback = visibleIndexes[0]!;
          const updatedTag = setXmlAttr(
            activeTagMatch[0],
            'activeTab',
            String(fallback)
          );
          newWorkbook =
            newWorkbook.slice(0, activeTagMatch.index) +
            updatedTag +
            newWorkbook.slice(activeTagMatch.index + activeTagMatch[0].length);
        }
      }
    }

    const out = rewriteZipEntries(
      buffer,
      new Map([['xl/workbook.xml', Buffer.from(newWorkbook, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: hidden
        ? `工作表「${targetName}」已隐藏（原生回退）`
        : `工作表「${targetName}」已显示（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置工作表可见性失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
