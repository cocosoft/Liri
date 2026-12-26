/**
 * Office 模板占位符填充（2026-12-25；七批新增块循环/条件）
 *
 * 对既有 docx/xlsx/pptx 模板中的文本占位符做原生 OOXML 替换：
 * - 支持占位符被拆散到同一段落/单元格/幻灯片的多个文本 run（w:t / t / a:t）；
 * - 保留首个受影响 run 的格式与非文本节点；替换值按纯文本写回；
 * - 支持 `a.b` 点号路径读取嵌套数据；值可为字符串/数字/布尔/空值/标量数组；
 * - 块语法（仅 docx 段落/表格行与 pptx 段落；不支持嵌套；xlsx 不支持）：
 *   `{{#each items}}...{{/each}}`、`{{#if key}}...{{else}}...{{/if}}`
 *   块标记必须独占一个段落或一个表格行（该行仅含标记文本）；循环内用 `{{this}}`
 *   引用标量元素，对象元素直接使用其字段；支持外层作用域回退；
 * - 默认 strict：存在未提供数据的普通占位符或 #each 数组时整体失败（不产出半成品）；
 *   `strict=false` 时保留原占位符并在结果 unresolved 中列出。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges } from '../edit/NativeOfficeEdit';
import {
  decodeXmlEntities,
  rewriteZipEntries,
  xmlEscape,
} from '../edit/ooxmlXml';

export interface OfficeTemplateFillInput {
  buffer: Buffer;
  format: string;
  data: Record<string, unknown>;
  /** 默认 true：未提供数据的占位符导致失败；false：保留原样并报告 unresolved */
  strict?: boolean;
}

export type OfficeTemplateFillOutcome =
  | {
      ok: true;
      buffer: Buffer;
      summary: string;
      replaced: number;
      unresolved: string[];
    }
  | { ok: false; reason: string };

interface FillStats {
  replaced: number;
  encountered: number;
  unresolved: Set<string>;
  invalid: Map<string, string>;
}

interface TextToken {
  fullStart: number;
  fullEnd: number;
  openTag: string;
  text: string;
  textStart: number;
  textEnd: number;
}

interface PlaceholderEdit {
  start: number;
  end: number;
  replacement: string;
}

type Scope = Record<string, unknown>;
type BlockKind = 'each' | 'if';
type BlockMarker =
  | { kind: 'open'; block: BlockKind; key: string }
  | { kind: 'close'; block: BlockKind }
  | { kind: 'else' };

interface ContainerItem {
  start: number;
  end: number;
  raw: string;
  text: string;
}

const PLACEHOLDER_SOURCE =
  '\\{\\{\\s*([A-Za-z0-9_.\\-\\u4e00-\\u9fa5]+)\\s*\\}\\}';
const BLOCK_MARKER_TEST = /\{\{\s*(?:#each|#if|\/each|\/if|else)\b/;

function lookupInScope(
  scope: Scope,
  key: string
): { found: boolean; value?: unknown } {
  if (Object.prototype.hasOwnProperty.call(scope, key)) {
    return { found: true, value: scope[key] };
  }
  if (!key.includes('.')) return { found: false };
  let current: unknown = scope;
  for (const part of key.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.prototype.hasOwnProperty.call(current, part)
    ) {
      return { found: false };
    }
    current = (current as Record<string, unknown>)[part];
  }
  return { found: true, value: current };
}

function lookupScoped(
  scopes: readonly Scope[],
  key: string
): { found: boolean; value?: unknown } {
  for (const scope of scopes) {
    const result = lookupInScope(scope, key);
    if (result.found) return result;
  }
  return { found: false };
}

function resolvePlaceholder(
  scopes: readonly Scope[],
  key: string
): { found: boolean; value?: string; error?: string } {
  const looked = lookupScoped(scopes, key);
  if (!looked.found) return { found: false };
  const current = looked.value;
  if (current === null || current === undefined) {
    return { found: true, value: '' };
  }
  if (Array.isArray(current)) {
    if (
      current.some(
        (item) =>
          item !== null && typeof item === 'object' && item !== undefined
      )
    ) {
      return {
        found: true,
        error: `占位符 ${key} 的数组包含对象，请改用标量数组或逐项字段`,
      };
    }
    return {
      found: true,
      value: current
        .map((item) =>
          item === null || item === undefined ? '' : String(item)
        )
        .join(', '),
    };
  }
  if (
    typeof current === 'string' ||
    typeof current === 'number' ||
    typeof current === 'boolean' ||
    typeof current === 'bigint'
  ) {
    return { found: true, value: String(current) };
  }
  return {
    found: true,
    error: `占位符 ${key} 的值是对象，请使用点号路径（如 ${key}.name）引用具体字段`,
  };
}

function applyEditsToTokens(
  tokens: readonly TextToken[],
  edits: readonly PlaceholderEdit[]
): string[] {
  const outputs: string[] = [];
  for (const token of tokens) {
    let out = '';
    let pos = token.textStart;
    for (const edit of edits) {
      if (edit.end <= token.textStart) continue;
      if (edit.start >= token.textEnd) break;
      const overlapStart = Math.max(pos, edit.start);
      if (overlapStart > pos) {
        out += token.text.slice(
          pos - token.textStart,
          Math.min(overlapStart, token.textEnd) - token.textStart
        );
        pos = Math.min(overlapStart, token.textEnd);
      }
      if (edit.start >= token.textStart && edit.start < token.textEnd) {
        out += edit.replacement;
      }
      const coveredEnd = Math.min(token.textEnd, edit.end);
      if (coveredEnd > pos) pos = coveredEnd;
      if (pos >= token.textEnd) break;
    }
    if (pos < token.textEnd) {
      out += token.text.slice(pos - token.textStart);
    }
    outputs.push(out);
  }
  return outputs;
}

function serializeTextToken(
  openTag: string,
  tagName: string,
  text: string
): string {
  const needsPreserve = /^\s|\s$/.test(text) && !/xml:space\s*=/.test(openTag);
  const tag = needsPreserve
    ? openTag.replace(/>$/, ' xml:space="preserve">')
    : openTag;
  return `${tag}${xmlEscape(text)}</${tagName}>`;
}

function markBlockInvalid(stats: FillStats, message: string): void {
  if (!stats.invalid.has('block')) stats.invalid.set('block', message);
}

function fillContainerXml(
  containerXml: string,
  tokenTag: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  const tokenRe = new RegExp(
    `<${tokenTag}\\b([^>]*)>([\\s\\S]*?)<\\/${tokenTag}>`,
    'g'
  );
  const tokens: TextToken[] = [];
  let joined = '';
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(containerXml))) {
    const full = match[0];
    const openTag = /^<[^>]+>/.exec(full)?.[0] ?? `<${tokenTag}>`;
    const text = decodeXmlEntities(match[2] ?? '');
    const textStart = joined.length;
    joined += text;
    tokens.push({
      fullStart: match.index,
      fullEnd: match.index + full.length,
      openTag,
      text,
      textStart,
      textEnd: joined.length,
    });
  }
  if (tokens.length === 0) return containerXml;
  if (BLOCK_MARKER_TEST.test(joined)) {
    markBlockInvalid(
      stats,
      '存在未闭合或语法错误的模板块标记（支持 {{#each 数组}}...{{/each}}、{{#if 条件}}...{{else}}...{{/if}}）'
    );
  }
  if (!joined.includes('{{')) return containerXml;

  const placeholderRe = new RegExp(PLACEHOLDER_SOURCE, 'g');
  const edits: PlaceholderEdit[] = [];
  let placeholder: RegExpExecArray | null;
  while ((placeholder = placeholderRe.exec(joined))) {
    stats.encountered += 1;
    const key = placeholder[1]!;
    const resolved = resolvePlaceholder(scopes, key);
    if (!resolved.found) {
      stats.unresolved.add(key);
      continue;
    }
    if (resolved.error) {
      stats.invalid.set(key, resolved.error);
      continue;
    }
    edits.push({
      start: placeholder.index,
      end: placeholder.index + placeholder[0].length,
      replacement: resolved.value ?? '',
    });
  }
  if (edits.length === 0) return containerXml;
  stats.replaced += edits.length;
  const outputs = applyEditsToTokens(tokens, edits);
  let result = '';
  let last = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    result += containerXml.slice(last, token.fullStart);
    result += serializeTextToken(token.openTag, tokenTag, outputs[i] ?? '');
    last = token.fullEnd;
  }
  result += containerXml.slice(last);
  return result;
}

function fillContainersInXml(
  xml: string,
  containerTag: string,
  tokenTag: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  const containerRe = new RegExp(
    `<${containerTag}\\b[^>]*>[\\s\\S]*?<\\/${containerTag}>`,
    'g'
  );
  return xml.replace(containerRe, (containerXml) =>
    fillContainerXml(containerXml, tokenTag, scopes, stats)
  );
}

function plainTextOfXml(xml: string, tokenTag: string): string {
  const re = new RegExp(
    `<${tokenTag}\\b[^>]*>([\\s\\S]*?)<\\/${tokenTag}>`,
    'g'
  );
  let text = '';
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    text += decodeXmlEntities(match[1] ?? '');
  }
  return text;
}

function parseBlockMarker(text: string): BlockMarker | null {
  const trimmed = text.trim();
  let match =
    /^\{\{\s*#(each|if)\s+([A-Za-z0-9_.\-\u4e00-\u9fa5]+)\s*\}\}$/.exec(
      trimmed
    );
  if (match) {
    return {
      kind: 'open',
      block: match[1] as BlockKind,
      key: match[2]!,
    };
  }
  match = /^\{\{\s*\/(each|if)\s*\}\}$/.exec(trimmed);
  if (match) {
    return { kind: 'close', block: match[1] as BlockKind };
  }
  if (/^\{\{\s*else\s*\}\}$/.test(trimmed)) return { kind: 'else' };
  return null;
}

function isTemplateTruthy(value: unknown): boolean {
  if (
    value === null ||
    value === undefined ||
    value === false ||
    value === '' ||
    value === 0
  ) {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function buildLoopScopes(
  entry: unknown,
  parentScopes: readonly Scope[]
): Scope[] {
  const scope: Scope = {};
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    Object.assign(scope, entry as Scope);
  } else {
    scope.this = entry ?? '';
  }
  return [scope, ...parentScopes];
}

function expandContainerBlocks(
  xml: string,
  items: readonly ContainerItem[],
  scopes: readonly Scope[],
  stats: FillStats,
  renderFragment: (fragment: string, fragmentScopes: readonly Scope[]) => string
): string {
  if (items.length === 0) return xml;
  let out = '';
  let cursor = 0;
  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    out += xml.slice(cursor, item.start);
    const marker = parseBlockMarker(item.text);
    if (!marker || marker.kind === 'close' || marker.kind === 'else') {
      if (marker) {
        markBlockInvalid(stats, `意外的模板块标记：${item.text.trim()}`);
      }
      out += item.raw;
      cursor = item.end;
      i += 1;
      continue;
    }
    let depth = 1;
    let elseIndex = -1;
    let closeIndex = -1;
    let nested = false;
    for (let j = i + 1; j < items.length; j++) {
      const innerMarker = parseBlockMarker(items[j]!.text);
      if (!innerMarker) continue;
      if (innerMarker.kind === 'open') {
        depth += 1;
        nested = true;
      } else if (innerMarker.kind === 'close') {
        depth -= 1;
        if (depth === 0) {
          closeIndex = j;
          break;
        }
      } else if (innerMarker.kind === 'else' && depth === 1 && elseIndex < 0) {
        elseIndex = j;
      }
    }
    if (closeIndex < 0) {
      markBlockInvalid(
        stats,
        `模板块 {{#${marker.block} ${marker.key}}} 缺少闭合标记 {{/${marker.block}}}`
      );
      out += item.raw;
      cursor = item.end;
      i += 1;
      continue;
    }
    const closeItem = items[closeIndex]!;
    const closeMarker = parseBlockMarker(closeItem.text) as {
      kind: 'close';
      block: BlockKind;
    };
    if (nested) {
      markBlockInvalid(stats, '不支持嵌套的模板块标记（{{#each}}/{{#if}}）');
      out += xml.slice(item.start, closeItem.end);
      cursor = closeItem.end;
      i = closeIndex + 1;
      continue;
    }
    if (
      closeMarker.block !== marker.block ||
      (marker.block === 'each' && elseIndex >= 0)
    ) {
      markBlockInvalid(
        stats,
        `模板块标记不匹配：{{#${marker.block} ${marker.key}}}`
      );
      out += xml.slice(item.start, closeItem.end);
      cursor = closeItem.end;
      i = closeIndex + 1;
      continue;
    }
    const trueEnd = elseIndex >= 0 ? items[elseIndex]!.start : closeItem.start;
    const trueFragment = xml.slice(item.end, trueEnd);
    const falseFragment =
      elseIndex >= 0 ? xml.slice(items[elseIndex]!.end, closeItem.start) : '';
    if (
      BLOCK_MARKER_TEST.test(trueFragment) ||
      (falseFragment !== '' && BLOCK_MARKER_TEST.test(falseFragment))
    ) {
      markBlockInvalid(stats, '不支持嵌套的模板块标记（{{#each}}/{{#if}}）');
      out += xml.slice(item.start, closeItem.end);
      cursor = closeItem.end;
      i = closeIndex + 1;
      continue;
    }
    stats.encountered += 1;
    if (marker.block === 'each') {
      const resolved = lookupScoped(scopes, marker.key);
      if (!resolved.found) {
        stats.unresolved.add(marker.key);
      } else if (!Array.isArray(resolved.value)) {
        stats.invalid.set(marker.key, `{{#each ${marker.key}}} 的值必须是数组`);
      } else {
        for (const entry of resolved.value) {
          out += renderFragment(trueFragment, buildLoopScopes(entry, scopes));
        }
      }
    } else {
      const resolved = lookupScoped(scopes, marker.key);
      const truthy = resolved.found && isTemplateTruthy(resolved.value);
      if (truthy) {
        out += renderFragment(trueFragment, scopes);
      } else if (falseFragment !== '') {
        out += renderFragment(falseFragment, scopes);
      }
    }
    cursor = closeItem.end;
    i = closeIndex + 1;
  }
  out += xml.slice(cursor);
  return out;
}

function buildItems(
  innerXml: string,
  containerTag: string,
  tokenTag: string
): ContainerItem[] {
  return findDirectChildTagRanges(innerXml, containerTag).map((range) => {
    const raw = innerXml.slice(range.start, range.end);
    return {
      start: range.start,
      end: range.end,
      raw,
      text: plainTextOfXml(raw, tokenTag),
    };
  });
}

function expandParagraphsInInner(
  innerXml: string,
  containerTag: 'w:p' | 'a:p',
  tokenTag: 'w:t' | 'a:t',
  scopes: readonly Scope[],
  stats: FillStats
): string {
  const items = buildItems(innerXml, containerTag, tokenTag);
  return expandContainerBlocks(
    innerXml,
    items,
    scopes,
    stats,
    (fragment, fragmentScopes) =>
      fillContainersInXml(
        fragment,
        containerTag,
        tokenTag,
        fragmentScopes,
        stats
      )
  );
}

function expandRootParagraphs(
  xml: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  const withoutDecl = xml.replace(/<\?[\s\S]*?\?>/g, '');
  const rootMatch = /<([A-Za-z0-9_:-]+)\b[^>]*>/.exec(withoutDecl);
  if (!rootMatch) return xml;
  const rootName = rootMatch[1]!;
  const openMatch = new RegExp(`<${rootName}\\b[^>]*>`).exec(xml);
  if (!openMatch || /\/\s*>$/.test(openMatch[0])) return xml;
  const closeTag = `</${rootName}>`;
  const closeIndex = xml.lastIndexOf(closeTag);
  if (closeIndex < 0) return xml;
  const innerStart = openMatch.index + openMatch[0].length;
  const inner = xml.slice(innerStart, closeIndex);
  const expanded = expandParagraphsInInner(inner, 'w:p', 'w:t', scopes, stats);
  if (expanded === inner) return xml;
  return xml.slice(0, innerStart) + expanded + xml.slice(closeIndex);
}

function expandDocxBodyParagraphs(
  xml: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  const open = /<w:body\b[^>]*>/.exec(xml);
  if (!open) return xml;
  const innerStart = open.index + open[0].length;
  const closeIndex = xml.indexOf('</w:body>', innerStart);
  if (closeIndex < 0) return xml;
  const inner = xml.slice(innerStart, closeIndex);
  const expanded = expandParagraphsInInner(inner, 'w:p', 'w:t', scopes, stats);
  if (expanded === inner) return xml;
  return xml.slice(0, innerStart) + expanded + xml.slice(closeIndex);
}

function expandDocxTableRowBlocks(
  xml: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  return xml.replace(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/g, (tableXml) => {
    const open = /^<w:tbl\b[^>]*>/.exec(tableXml)?.[0];
    if (!open) return tableXml;
    const closeIndex = tableXml.lastIndexOf('</w:tbl>');
    if (closeIndex < 0) return tableXml;
    const inner = tableXml.slice(open.length, closeIndex);
    const rows = findDirectChildTagRanges(inner, 'w:tr');
    if (rows.length === 0) return tableXml;
    const items = rows.map((range) => {
      const raw = inner.slice(range.start, range.end);
      return {
        start: range.start,
        end: range.end,
        raw,
        text: plainTextOfXml(raw, 'w:t'),
      };
    });
    const expandedInner = expandContainerBlocks(
      inner,
      items,
      scopes,
      stats,
      (fragment, fragmentScopes) =>
        fillContainersInXml(fragment, 'w:p', 'w:t', fragmentScopes, stats)
    );
    return open + expandedInner + '</w:tbl>';
  });
}

function expandDocxTableCellParagraphs(
  xml: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  return xml.replace(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g, (cellXml) => {
    const open = /^<w:tc\b[^>]*>/.exec(cellXml)?.[0];
    if (!open) return cellXml;
    const closeIndex = cellXml.lastIndexOf('</w:tc>');
    if (closeIndex < 0) return cellXml;
    const inner = cellXml.slice(open.length, closeIndex);
    const expanded = expandParagraphsInInner(
      inner,
      'w:p',
      'w:t',
      scopes,
      stats
    );
    if (expanded === inner) return cellXml;
    return open + expanded + '</w:tc>';
  });
}

function expandPptxParagraphBlocks(
  xml: string,
  scopes: readonly Scope[],
  stats: FillStats
): string {
  return xml.replace(/<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/g, (txXml) => {
    const open = /^<p:txBody\b[^>]*>/.exec(txXml)?.[0];
    if (!open) return txXml;
    const closeIndex = txXml.lastIndexOf('</p:txBody>');
    if (closeIndex < 0) return txXml;
    const inner = txXml.slice(open.length, closeIndex);
    const expanded = expandParagraphsInInner(
      inner,
      'a:p',
      'a:t',
      scopes,
      stats
    );
    if (expanded === inner) return txXml;
    return open + expanded + '</p:txBody>';
  });
}

/** 对单个 OOXML 条目执行占位符填充（按格式选择容器与文本节点标签）。 */
function fillEntryXml(
  xml: string,
  format: 'docx' | 'xlsx' | 'pptx',
  scopes: readonly Scope[],
  stats: FillStats
): string {
  if (format === 'docx') {
    let next = expandRootParagraphs(xml, scopes, stats);
    next = expandDocxBodyParagraphs(next, scopes, stats);
    next = expandDocxTableRowBlocks(next, scopes, stats);
    next = expandDocxTableCellParagraphs(next, scopes, stats);
    return fillContainersInXml(next, 'w:p', 'w:t', scopes, stats);
  }
  if (format === 'pptx') {
    const next = expandPptxParagraphBlocks(xml, scopes, stats);
    return fillContainersInXml(next, 'a:p', 'a:t', scopes, stats);
  }
  if (BLOCK_MARKER_TEST.test(xml)) {
    stats.invalid.set(
      'block',
      'xlsx 模板暂不支持循环/条件块标记（仅支持 docx/pptx）'
    );
    return xml;
  }
  // xlsx：共享字符串 <si> 与内联字符串 <is>
  const shared = fillContainersInXml(xml, 'si', 't', scopes, stats);
  return fillContainersInXml(shared, 'is', 't', scopes, stats);
}

function isTargetEntry(
  format: 'docx' | 'xlsx' | 'pptx',
  name: string
): boolean {
  if (format === 'docx') {
    return /^word\/(document|header\d+|footer\d+|footnotes|endnotes)\.xml$/.test(
      name
    );
  }
  if (format === 'xlsx') {
    return (
      name === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
    );
  }
  return /^ppt\/(slides|notesSlides|slideLayouts)\/(slide|notesSlide|slideLayout)\d+\.xml$/.test(
    name
  );
}

/** 执行模板占位符填充；失败返回 reason（不抛异常）。 */
export function fillOfficeTemplate(
  input: OfficeTemplateFillInput
): OfficeTemplateFillOutcome {
  try {
    const format = input.format;
    if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') {
      return { ok: false, reason: `模板填充暂不支持 ${format} 格式` };
    }
    if (
      !input.data ||
      typeof input.data !== 'object' ||
      Array.isArray(input.data)
    ) {
      return { ok: false, reason: '模板填充需要 props.data 对象' };
    }
    const strict = input.strict !== false;
    const zip = ZipArchive.open(input.buffer);
    const names = zip.names().filter((name) => isTargetEntry(format, name));
    if (names.length === 0) {
      return {
        ok: false,
        reason: `未找到可填充的 ${format} 文档条目`,
      };
    }
    const stats: FillStats = {
      replaced: 0,
      encountered: 0,
      unresolved: new Set(),
      invalid: new Map(),
    };
    const scopes: Scope[] = [input.data];
    const replacements = new Map<string, Buffer>();
    for (const name of names) {
      const original = zip.readText(name);
      const filled = fillEntryXml(original, format, scopes, stats);
      if (filled !== original) {
        replacements.set(name, Buffer.from(filled, 'utf8'));
      }
    }
    if (stats.invalid.size > 0) {
      const details = [...stats.invalid.entries()]
        .map(([key, error]) => `${key}：${error}`)
        .join('；');
      return { ok: false, reason: `占位符值非法：${details}` };
    }
    if (strict && stats.unresolved.size > 0) {
      return {
        ok: false,
        reason: `模板存在未提供数据的占位符：${[...stats.unresolved].map((key) => `{{${key}}}`).join('、')}`,
      };
    }
    if (stats.encountered === 0) {
      return { ok: false, reason: '模板中未找到 {{...}} 占位符' };
    }
    const unresolved = [...stats.unresolved];
    const summary =
      `模板填充完成：替换 ${stats.replaced} 处占位符` +
      (unresolved.length > 0
        ? `；保留未提供占位符 ${unresolved.map((key) => `{{${key}}}`).join('、')}`
        : '') +
      '（原生回退）';
    return {
      ok: true,
      buffer:
        replacements.size > 0
          ? rewriteZipEntries(input.buffer, replacements)
          : input.buffer,
      summary,
      replaced: stats.replaced,
      unresolved,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `模板填充失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
