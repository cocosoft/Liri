/**
 * Office 模板占位符填充（2026-12-25）
 *
 * 对既有 docx/xlsx/pptx 模板中的 `{{key}}` 占位符做原生 OOXML 文本替换：
 * - 支持占位符被拆散到同一段落/单元格/幻灯片的多个文本 run（w:t / t / a:t）；
 * - 保留首个受影响 run 的格式与非文本节点；替换值按纯文本写回；
 * - 支持 `a.b` 点号路径读取嵌套数据；值可为字符串/数字/布尔/空值/标量数组；
 * - 默认 strict：存在未提供数据的占位符时整体失败（不产出半成品）；
 *   `strict=false` 时保留原占位符并在结果 unresolved 中列出。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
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

const PLACEHOLDER_SOURCE =
  '\\{\\{\\s*([A-Za-z0-9_.\\-\\u4e00-\\u9fa5]+)\\s*\\}\\}';

function resolvePlaceholder(
  data: Record<string, unknown>,
  key: string
): { found: boolean; value?: string; error?: string } {
  let current: unknown = data;
  let found = true;
  if (Object.prototype.hasOwnProperty.call(data, key)) {
    current = data[key];
  } else if (key.includes('.')) {
    for (const part of key.split('.')) {
      if (
        current === null ||
        typeof current !== 'object' ||
        Array.isArray(current) ||
        !Object.prototype.hasOwnProperty.call(current, part)
      ) {
        found = false;
        break;
      }
      current = (current as Record<string, unknown>)[part];
    }
  } else {
    found = false;
  }
  if (!found) return { found: false };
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

function fillContainerXml(
  containerXml: string,
  tokenTag: string,
  data: Record<string, unknown>,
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
  if (tokens.length === 0 || !joined.includes('{{')) return containerXml;

  const placeholderRe = new RegExp(PLACEHOLDER_SOURCE, 'g');
  const edits: PlaceholderEdit[] = [];
  let placeholder: RegExpExecArray | null;
  while ((placeholder = placeholderRe.exec(joined))) {
    stats.encountered += 1;
    const key = placeholder[1]!;
    const resolved = resolvePlaceholder(data, key);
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
  data: Record<string, unknown>,
  stats: FillStats
): string {
  const containerRe = new RegExp(
    `<${containerTag}\\b[^>]*>[\\s\\S]*?<\\/${containerTag}>`,
    'g'
  );
  return xml.replace(containerRe, (containerXml) =>
    fillContainerXml(containerXml, tokenTag, data, stats)
  );
}

/** 对单个 OOXML 条目执行占位符填充（按格式选择容器与文本节点标签）。 */
function fillEntryXml(
  xml: string,
  format: 'docx' | 'xlsx' | 'pptx',
  data: Record<string, unknown>,
  stats: FillStats
): string {
  if (format === 'docx') {
    return fillContainersInXml(xml, 'w:p', 'w:t', data, stats);
  }
  if (format === 'pptx') {
    return fillContainersInXml(xml, 'a:p', 'a:t', data, stats);
  }
  // xlsx：共享字符串 <si> 与内联字符串 <is>
  const shared = fillContainersInXml(xml, 'si', 't', data, stats);
  return fillContainersInXml(shared, 'is', 't', data, stats);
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
    const replacements = new Map<string, Buffer>();
    for (const name of names) {
      const original = zip.readText(name);
      const filled = fillEntryXml(original, format, input.data, stats);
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
