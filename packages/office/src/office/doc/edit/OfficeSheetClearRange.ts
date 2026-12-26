/**
 * xlsx 区域内容清空（原生 OOXML，2026-12-25 十五批）：
 * - op=clear_range props { range, sheet? }：清空 A1 区域内单元格的值/公式，保留样式等属性；
 * - 目标区域含共享公式（<f t="shared">）时 fail-closed 拒绝，避免破坏共享公式引用；
 * - 清空普通公式后移除 xl/calcChain.xml 及其关系/Content Types Override。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  columnNameToIndex,
  parseA1Range,
  parseSheetNameProp,
  type A1Range,
} from './OfficeSheetLayoutEdit';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { getXmlAttr, mutateZipEntries, removeXmlAttr } from './ooxmlXml';

export type OfficeSheetClearRangeOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

interface CellReplacement {
  start: number;
  end: number;
  text: string;
}

function findSheetDataBounds(
  xml: string
): { innerStart: number; innerEnd: number } | null {
  const openMatch = /<sheetData\b[^>]*>/.exec(xml);
  if (!openMatch) return null;
  if (/\/\s*>$/.test(openMatch[0])) {
    const at = openMatch.index + openMatch[0].length;
    return { innerStart: at, innerEnd: at };
  }
  const innerStart = openMatch.index + openMatch[0].length;
  const innerEnd = xml.indexOf('</sheetData>', innerStart);
  if (innerEnd < 0) return null;
  return { innerStart, innerEnd };
}

function cellInRange(ref: string, range: A1Range): boolean {
  const match = /^([A-Za-z]{1,3})([1-9]\d*)$/.exec(ref.trim());
  if (!match) return false;
  const col = columnNameToIndex(match[1]!);
  const row = Number(match[2]);
  return (
    row >= range.r1 && row <= range.r2 && col >= range.c1 && col <= range.c2
  );
}

/** 移除公式计算链缓存（条目 + workbook 关系 + Content Types Override） */
function removeCalcChain(
  zip: ZipArchive,
  replacements: Map<string, Buffer>
): { removals: Set<string>; removed: boolean } {
  const removals = new Set<string>();
  const names = zip.names();
  if (!names.includes('xl/calcChain.xml')) {
    return { removals, removed: false };
  }
  removals.add('xl/calcChain.xml');
  const relsPath = 'xl/_rels/workbook.xml.rels';
  if (names.includes(relsPath)) {
    const relsXml = zip.readText(relsPath);
    const nextRels = relsXml.replace(/<Relationship\b[^>]*\/?>/g, (tag) => {
      const type = getXmlAttr(tag, 'Type') ?? '';
      const target = getXmlAttr(tag, 'Target') ?? '';
      return type.endsWith('/calcChain') || /calcChain\.xml$/i.test(target)
        ? ''
        : tag;
    });
    if (nextRels !== relsXml) {
      replacements.set(relsPath, Buffer.from(nextRels, 'utf8'));
    }
  }
  const typesPath = '[Content_Types].xml';
  if (names.includes(typesPath)) {
    const typesXml = zip.readText(typesPath);
    const nextTypes = typesXml.replace(
      /<Override\b[^>]*\/>|<Override\b[^>]*>[\s\S]*?<\/Override>/g,
      (tag) => {
        const openTag = /^<[^>]+>/.exec(tag)?.[0] ?? tag;
        return getXmlAttr(openTag, 'PartName') === '/xl/calcChain.xml'
          ? ''
          : tag;
      }
    );
    if (nextTypes !== typesXml) {
      replacements.set(typesPath, Buffer.from(nextTypes, 'utf8'));
    }
  }
  return { removals, removed: true };
}

export function clearXlsxRange(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetClearRangeOutcome {
  try {
    const parsedRange = parseA1Range(props.range);
    if (!parsedRange.ok) return parsedRange;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const range = parsedRange.range;

    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const bounds = findSheetDataBounds(sheetXml);
    if (!bounds) {
      return { ok: false, reason: '工作表缺少 sheetData 节点' };
    }
    const inner = sheetXml.slice(bounds.innerStart, bounds.innerEnd);
    const replacements: CellReplacement[] = [];
    let clearedCells = 0;
    let clearedFormulas = 0;

    const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>[\s\S]*?<\/row>/g;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(inner))) {
      const rowFull = rowMatch[0];
      const rowOpen = /^<row\b[^>]*>/.exec(rowFull)?.[0] ?? '';
      if (!rowOpen || /\/\s*>$/.test(rowOpen)) continue;
      const rowClose = rowFull.lastIndexOf('</row>');
      if (rowClose < 0) continue;
      const rowInner = rowFull.slice(rowOpen.length, rowClose);
      const cellRe = /<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowInner))) {
        const cellFull = cellMatch[0];
        const openTag = /^<c\b[^>]*>/.exec(cellFull)?.[0] ?? '';
        const ref = getXmlAttr(openTag, 'r') ?? '';
        if (!cellInRange(ref, range)) continue;
        const selfClosing = /\/\s*>$/.test(openTag);
        const cellInner = selfClosing
          ? ''
          : cellFull.slice(openTag.length, cellFull.lastIndexOf('</c>'));
        if (/<f\b[^>]*\bt\s*=\s*["']shared["']/i.test(cellInner)) {
          return {
            ok: false,
            reason: `clear_range 暂不支持清空共享公式单元格（${ref}）`,
          };
        }
        if (!/<(?:v|is|f)\b/.test(cellInner)) continue;
        if (/<f\b/.test(cellInner)) clearedFormulas += 1;
        const cleanedOpen = removeXmlAttr(openTag, 't');
        const emptyOpen = /\/\s*>$/.test(cleanedOpen)
          ? cleanedOpen
          : cleanedOpen.replace(/>$/, '/>');
        const start = rowMatch.index + rowOpen.length + cellMatch.index;
        replacements.push({
          start,
          end: start + cellFull.length,
          text: emptyOpen,
        });
        clearedCells += 1;
      }
    }

    if (clearedCells === 0) {
      return {
        ok: true,
        buffer,
        summary: `目标区域 ${range.normalized} 没有可清空的内容（原生回退）`,
      };
    }
    let newInner = inner;
    for (let i = replacements.length - 1; i >= 0; i -= 1) {
      const rep = replacements[i]!;
      newInner =
        newInner.slice(0, rep.start) + rep.text + newInner.slice(rep.end);
    }
    const newSheet =
      sheetXml.slice(0, bounds.innerStart) +
      newInner +
      sheetXml.slice(bounds.innerEnd);
    const entryReplacements = new Map<string, Buffer>([
      [resolved.partPath, Buffer.from(newSheet, 'utf8')],
    ]);
    let removals = new Set<string>();
    let chainRemoved = false;
    if (clearedFormulas > 0) {
      const chain = removeCalcChain(zip, entryReplacements);
      removals = chain.removals;
      chainRemoved = chain.removed;
    }
    const out = mutateZipEntries(buffer, {
      replacements: entryReplacements,
      removals,
    });
    const chainNote =
      clearedFormulas > 0
        ? `，清空 ${clearedFormulas} 个公式${chainRemoved ? '并移除计算链缓存' : ''}`
        : '';
    return {
      ok: true,
      buffer: out,
      summary: `已清空工作表「${resolved.sheetName}」区域 ${range.normalized} 内 ${clearedCells} 个单元格内容（保留样式${chainNote}）（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `清空区域失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
