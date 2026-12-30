/**
 * xlsx 工作表标签颜色（原生 OOXML，2026-12-25 十八批）：
 * - op=set_sheet_tab_color props { color: #RGB/#RRGGBB | none, sheet? }
 * - 维护 worksheet 的 sheetPr/tabColor（rgb="FFRRGGBB"）；none 移除 tabColor。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { parseSheetNameProp } from './OfficeSheetLayoutEdit';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { rewriteZipEntries, setXmlAttr } from './ooxmlXml';

export type OfficeSheetTabColorOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

function parseColor(
  raw: unknown
):
  | { ok: true; removed: boolean; argb?: string }
  | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'color 必须是 #RGB/#RRGGBB 或 none 字符串' };
  }
  const text = raw.trim();
  if (text.toLowerCase() === 'none') {
    return { ok: true, removed: true };
  }
  const hex = text.replace(/^#/, '');
  let rgb: string;
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    rgb = hex
      .split('')
      .map((ch) => ch + ch)
      .join('')
      .toUpperCase();
  } else if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    rgb = hex.toUpperCase();
  } else {
    return {
      ok: false,
      reason: `color 格式非法：${raw}（需 #RRGGBB 或 #RGB）`,
    };
  }
  return { ok: true, removed: false, argb: `FF${rgb}` };
}

export function setXlsxSheetTabColor(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetTabColorOutcome {
  try {
    const parsedColor = parseColor(props.color);
    if (!parsedColor.ok) return parsedColor;
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;

    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    const sheetXml = zip.readText(resolved.partPath);
    const openMatch = /<worksheet\b[^>]*>/.exec(sheetXml);
    if (!openMatch) {
      return { ok: false, reason: '工作表缺少 worksheet 根节点' };
    }
    const openEnd = openMatch.index + openMatch[0].length;
    const sheetPrPattern =
      /<sheetPr\b[^>]*\/>|<sheetPr\b[^>]*>[\s\S]*?<\/sheetPr>/;
    const sheetPrMatch = sheetPrPattern.exec(sheetXml);

    let nextXml: string;
    if (parsedColor.removed) {
      if (!sheetPrMatch) {
        return {
          ok: true,
          buffer,
          summary: `工作表「${resolved.sheetName}」未设置标签颜色（原生回退）`,
        };
      }
      const prFull = sheetPrMatch[0];
      const prOpen = /^<sheetPr\b[^>]*>/.exec(prFull)?.[0] ?? '<sheetPr>';
      if (/\/\s*>$/.test(prOpen)) {
        return {
          ok: true,
          buffer,
          summary: `工作表「${resolved.sheetName}」未设置标签颜色（原生回退）`,
        };
      }
      const prCloseIdx = prFull.lastIndexOf('</sheetPr>');
      const prInner = prFull.slice(prOpen.length, prCloseIdx);
      const newInner = prInner.replace(
        /<tabColor\b[^>]*\/>|<tabColor\b[^>]*>[\s\S]*?<\/tabColor>/g,
        ''
      );
      const rebuilt = `${prOpen}${newInner}</sheetPr>`;
      nextXml =
        sheetXml.slice(0, sheetPrMatch.index) +
        rebuilt +
        sheetXml.slice(sheetPrMatch.index + prFull.length);
    } else {
      const argb = parsedColor.argb!;
      const tabXml = `<tabColor rgb="${argb}"/>`;
      if (sheetPrMatch) {
        const prFull = sheetPrMatch[0];
        const prOpenRaw = /^<sheetPr\b[^>]*>/.exec(prFull)?.[0] ?? '<sheetPr>';
        const prSelfClosing = /\/\s*>$/.test(prOpenRaw);
        const prOpen = prSelfClosing
          ? prOpenRaw.replace(/\/\s*>$/, '>')
          : prOpenRaw;
        let prInner = prSelfClosing
          ? ''
          : prFull.slice(prOpenRaw.length, prFull.lastIndexOf('</sheetPr>'));
        const existingTab = /<tabColor\b[^>]*\/>/.exec(prInner);
        // 清理 theme/indexed/auto 属性并写入 rgb
        let cleanedTab = existingTab ? existingTab[0] : tabXml;
        cleanedTab = cleanedTab.replace(
          /\s(?:theme|indexed|auto)="[^"]*"/g,
          ''
        );
        cleanedTab = setXmlAttr(cleanedTab, 'rgb', argb);
        if (existingTab) {
          prInner =
            prInner.slice(0, existingTab.index) +
            cleanedTab +
            prInner.slice(existingTab.index + existingTab[0].length);
        } else {
          prInner = cleanedTab + prInner;
        }
        const rebuilt = `${prOpen}${prInner}</sheetPr>`;
        nextXml =
          sheetXml.slice(0, sheetPrMatch.index) +
          rebuilt +
          sheetXml.slice(sheetPrMatch.index + prFull.length);
      } else {
        const sheetPrXml = `<sheetPr><tabColor rgb="${argb}"/></sheetPr>`;
        nextXml =
          sheetXml.slice(0, openEnd) + sheetPrXml + sheetXml.slice(openEnd);
      }
    }

    if (nextXml === sheetXml) {
      return {
        ok: true,
        buffer,
        summary: `工作表「${resolved.sheetName}」标签颜色未变化（原生回退）`,
      };
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(nextXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: parsedColor.removed
        ? `工作表「${resolved.sheetName}」标签颜色已清除（原生回退）`
        : `工作表「${resolved.sheetName}」标签颜色已设为 #${parsedColor.argb!.slice(2)}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置工作表标签颜色失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
