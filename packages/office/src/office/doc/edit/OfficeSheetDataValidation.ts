/**
 * xlsx 数据验证（下拉列表，原生 OOXML，2026-12-25 二十四批）：
 * - op=set_data_validation props { range, values: string[] | string, sheet?, allow_blank? }
 * - values 为数组/逗号分隔字符串时写入内联列表 `"A,B"`；字符串以 `=` 开头时作为列表公式引用；
 * - 维护 worksheet 的 dataValidations/dataValidation（同 sqref 覆盖，保留其它验证），按 OOXML 顺序插入。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveXlsxWorksheetPath } from './OfficeLayoutAndStructureEdit';
import { parseA1Range, parseSheetNameProp } from './OfficeSheetLayoutEdit';
import { getXmlAttr, rewriteZipEntries, xmlEscape } from './ooxmlXml';

export type OfficeSheetDataValidationOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

const DATA_VALIDATIONS_BLOCK =
  /<dataValidations\b[^>]*\/>|<dataValidations\b[^>]*>[\s\S]*?<\/dataValidations>/;
const DATA_VALIDATION_ITEM =
  /<dataValidation\b[^>]*\/>|<dataValidation\b[^>]*>[\s\S]*?<\/dataValidation>/g;
const AFTER_DATA_VALIDATIONS_TAG =
  /<(?:hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/;

function parseListValues(
  raw: unknown
): { ok: true; values: string[] } | { ok: false; reason: string } {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { ok: false, reason: 'values 至少需要包含一个选项' };
    }
    const values: string[] = [];
    for (const item of raw) {
      if (
        typeof item !== 'string' &&
        typeof item !== 'number' &&
        typeof item !== 'boolean'
      ) {
        return {
          ok: false,
          reason: 'values 数组元素必须是字符串/数字/布尔值',
        };
      }
      const text = String(item).trim();
      if (text === '') {
        return { ok: false, reason: 'values 不能包含空选项' };
      }
      values.push(text);
    }
    return { ok: true, values };
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') {
      return { ok: false, reason: 'values 不能为空' };
    }
    const values = text
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (values.length === 0) {
      return { ok: false, reason: 'values 至少需要包含一个选项' };
    }
    return { ok: true, values };
  }
  return {
    ok: false,
    reason: 'values 必须是选项数组、逗号分隔字符串或以 = 开头的公式引用',
  };
}

function buildFormulaContent(
  raw: unknown
):
  | { ok: true; formula: string; label: string }
  | { ok: false; reason: string } {
  if (typeof raw === 'string' && raw.trim().startsWith('=')) {
    const formula = raw.trim();
    if (formula.length < 2 || formula.length > 500) {
      return {
        ok: false,
        reason: 'values 公式引用长度必须在 2–500 字符之间',
      };
    }
    return { ok: true, formula, label: `公式 ${formula}` };
  }
  const parsed = parseListValues(raw);
  if (!parsed.ok) return parsed;
  if (parsed.values.some((item) => /[,\n]/.test(item))) {
    return {
      ok: false,
      reason: '列表选项不能包含逗号或换行（可改用 = 开头的公式引用）',
    };
  }
  const literal = `"${parsed.values.map((item) => item.replace(/"/g, '""')).join(',')}"`;
  if (literal.length > 255) {
    return {
      ok: false,
      reason: '内联列表选项总长度不能超过 255 字符（可改用 = 开头的公式引用）',
    };
  }
  return {
    ok: true,
    formula: literal,
    label: `列表 ${parsed.values.join('/')}`,
  };
}

export function setXlsxDataValidation(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeSheetDataValidationOutcome {
  try {
    const rangeResult = parseA1Range(props.range);
    if (!rangeResult.ok) return rangeResult;
    const range = rangeResult.range.normalized;
    const formula = buildFormulaContent(props.values);
    if (!formula.ok) return formula;
    let allowBlank = true;
    if (props.allow_blank !== undefined) {
      if (typeof props.allow_blank !== 'boolean') {
        return { ok: false, reason: 'allow_blank 必须是布尔值' };
      }
      allowBlank = props.allow_blank;
    }
    const sheetProp = parseSheetNameProp(props);
    if (!sheetProp.ok) return sheetProp;
    const zip = ZipArchive.open(buffer);
    const resolved = resolveXlsxWorksheetPath(zip, sheetProp.sheetName);
    if (!resolved.ok) return resolved;
    let sheetXml = zip.readText(resolved.partPath);

    const block = DATA_VALIDATIONS_BLOCK.exec(sheetXml);
    let existingItems: string[] = [];
    if (block && !/^<dataValidations\b[^>]*\/\s*>$/.test(block[0])) {
      const inner = block[0]
        .replace(/^<dataValidations\b[^>]*>/, '')
        .replace(/<\/dataValidations>\s*$/, '');
      existingItems = inner.match(DATA_VALIDATION_ITEM) ?? [];
    }
    const keptItems = existingItems.filter((item) => {
      const openTag = /^<dataValidation\b[^>]*>/.exec(item)?.[0] ?? item;
      return getXmlAttr(openTag, 'sqref') !== range;
    });
    const newItem =
      `<dataValidation type="list" allowBlank="${allowBlank ? '1' : '0'}" ` +
      `showInputMessage="1" showErrorMessage="1" sqref="${range}">` +
      `<formula1>${xmlEscape(formula.formula)}</formula1></dataValidation>`;
    const items = [...keptItems, newItem];
    const blockXml = `<dataValidations count="${items.length}">${items.join('')}</dataValidations>`;

    if (block) {
      sheetXml =
        sheetXml.slice(0, block.index) +
        blockXml +
        sheetXml.slice(block.index + block[0].length);
    } else {
      const anchor = AFTER_DATA_VALIDATIONS_TAG.exec(sheetXml);
      let insertAt = anchor?.index;
      if (insertAt === undefined) {
        const closeIndex = sheetXml.lastIndexOf('</worksheet>');
        if (closeIndex < 0) {
          return { ok: false, reason: 'xlsx 工作表缺少 worksheet 根节点' };
        }
        insertAt = closeIndex;
      }
      sheetXml =
        sheetXml.slice(0, insertAt) + blockXml + sheetXml.slice(insertAt);
    }

    const out = rewriteZipEntries(
      buffer,
      new Map([[resolved.partPath, Buffer.from(sheetXml, 'utf8')]])
    );
    return {
      ok: true,
      buffer: out,
      summary: `工作表「${resolved.sheetName}」区域 ${range} 已设置数据验证（${formula.label}，原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置数据验证失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
