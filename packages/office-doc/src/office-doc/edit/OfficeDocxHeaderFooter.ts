/**
 * docx 页眉/页脚文本编辑（原生 OOXML，2026-12-25 五批）：
 * - op=header_footer props { header?: string, footer?: string }
 * - 仅作用于正文末尾主节 sectPr；需要时创建 word/headerN.xml / word/footerN.xml、
 *   文档关系与 Content Types Override。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { findDirectChildTagRanges, readDocxBody } from './NativeOfficeEdit';
import {
  getXmlAttr,
  mutateZipEntries,
  setXmlAttr,
  xmlEscape,
} from './ooxmlXml';

export type OfficeDocxHeaderFooterOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

type HeaderFooterKind = 'header' | 'footer';

const DOCX_REL_NS =
  'http://schemas.openxmlformats.org/package/2006/relationships';
const HEADER_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header';
const FOOTER_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer';
const HEADER_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml';
const FOOTER_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml';
const WORD_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

interface RelEntry {
  id: string;
  type: string;
  target: string;
}

function listRelationships(
  relsXml: string
): Array<RelEntry & { start: number; end: number }> {
  const entries: Array<RelEntry & { start: number; end: number }> = [];
  const re = /<Relationship\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(relsXml))) {
    const tag = match[0];
    entries.push({
      id: getXmlAttr(tag, 'Id') ?? '',
      type: getXmlAttr(tag, 'Type') ?? '',
      target: getXmlAttr(tag, 'Target') ?? '',
      start: match.index,
      end: match.index + tag.length,
    });
  }
  return entries;
}

function nextRelId(rels: readonly RelEntry[]): string {
  const ids = new Set(rels.map((entry) => entry.id));
  let max = 0;
  for (const id of ids) {
    const num = /^rId(\d+)$/.exec(id)?.[1];
    if (num) max = Math.max(max, Number(num));
  }
  let next = max + 1;
  while (ids.has(`rId${next}`)) next += 1;
  return `rId${next}`;
}

function resolveWordTarget(target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  if (target.startsWith('word/')) return target;
  return `word/${target.replace(/^\.\//, '')}`;
}

function nextPartPath(
  names: readonly string[],
  kind: HeaderFooterKind
): string {
  let max = 0;
  const re = new RegExp(`^word/${kind}(\\d+)\\.xml$`);
  for (const name of names) {
    const match = re.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  let next = max + 1;
  while (names.includes(`word/${kind}${next}.xml`)) next += 1;
  return `word/${kind}${next}.xml`;
}

function buildHeaderFooterParagraph(text: string): string {
  if (text === '') return '<w:p/>';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const runs: string[] = [];
  lines.forEach((line, index) => {
    if (index > 0) runs.push('<w:r><w:br/></w:r>');
    if (line === '') return;
    const space = /^\s|\s$/.test(line) ? ' xml:space="preserve"' : '';
    runs.push(`<w:r><w:t${space}>${xmlEscape(line)}</w:t></w:r>`);
  });
  return `<w:p>${runs.join('')}</w:p>`;
}

function buildHeaderFooterPartXml(
  kind: HeaderFooterKind,
  text: string,
  existingXml?: string
): string {
  const tag = kind === 'header' ? 'w:hdr' : 'w:ftr';
  let open = `<${tag} ${WORD_NS}>`;
  if (existingXml) {
    const trimmed = existingXml.trim();
    if (new RegExp(`^<${tag}\\b[^>]*\\/\\s*>$`).test(trimmed)) {
      open = trimmed.replace(/\/\s*>$/, '>');
    } else {
      const openMatch = new RegExp(`^<${tag}\\b[^>]*>`).exec(trimmed);
      if (openMatch) open = openMatch[0];
    }
  }
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    open +
    buildHeaderFooterParagraph(text) +
    `</${tag}>`
  );
}

function insertBeforeClose(
  xml: string,
  closeTag: string,
  insertion: string
): string {
  const index = xml.lastIndexOf(closeTag);
  if (index < 0) throw new Error(`缺少 ${closeTag} 结束标签`);
  return xml.slice(0, index) + insertion + xml.slice(index);
}

function ensureContentType(
  contentTypesXml: string,
  partPath: string,
  contentType: string
): string {
  const partName = `/${partPath}`;
  const re = /<Override\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(contentTypesXml))) {
    if (getXmlAttr(match[0], 'PartName') === partName) {
      return contentTypesXml;
    }
  }
  return insertBeforeClose(
    contentTypesXml,
    '</Types>',
    `<Override PartName="${xmlEscape(partName)}" ContentType="${contentType}"/>`
  );
}

export function setDocxHeaderFooter(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficeDocxHeaderFooterOutcome {
  try {
    const header = props.header;
    const footer = props.footer;
    if (header === undefined && footer === undefined) {
      return {
        ok: false,
        reason: 'header_footer 需要 props.header 或 props.footer（字符串）',
      };
    }
    if (header !== undefined && typeof header !== 'string') {
      return { ok: false, reason: 'props.header 必须是字符串' };
    }
    if (footer !== undefined && typeof footer !== 'string') {
      return { ok: false, reason: 'props.footer 必须是字符串' };
    }
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    for (const required of ['word/document.xml', '[Content_Types].xml']) {
      if (!names.includes(required)) {
        return { ok: false, reason: `docx 缺少条目：${required}` };
      }
    }
    const docXml = zip.readText('word/document.xml');
    const body = readDocxBody(docXml);
    if (!body) return { ok: false, reason: 'docx 缺少 w:body 节点' };

    const relsPath = 'word/_rels/document.xml.rels';
    let relsXml = names.includes(relsPath)
      ? zip.readText(relsPath)
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${DOCX_REL_NS}"></Relationships>`;
    const relsExisted = names.includes(relsPath);
    let contentTypesXml = zip.readText('[Content_Types].xml');
    let rels = listRelationships(relsXml);

    const sectPrs = findDirectChildTagRanges(body.bodyXml, 'w:sectPr');
    const hasBodySectPr = sectPrs.length > 0;
    const sectPrRange = hasBodySectPr ? sectPrs[sectPrs.length - 1]! : null;
    let sectPrXml = sectPrRange
      ? body.bodyXml.slice(sectPrRange.start, sectPrRange.end)
      : '<w:sectPr></w:sectPr>';

    const replacements = new Map<string, Buffer>();
    const additions = new Map<string, Buffer>();
    const changedKinds: string[] = [];

    const applyKind = (kind: HeaderFooterKind, text: string): string | null => {
      const refTagName = `w:${kind}Reference`;
      const relType = kind === 'header' ? HEADER_REL_TYPE : FOOTER_REL_TYPE;
      const contentType =
        kind === 'header' ? HEADER_CONTENT_TYPE : FOOTER_CONTENT_TYPE;
      const refRe = new RegExp(`<${refTagName}\\b[^>]*\\/?>`, 'g');
      let defaultRef: { start: number; end: number; full: string } | null =
        null;
      let match: RegExpExecArray | null;
      while ((match = refRe.exec(sectPrXml))) {
        const tag = match[0];
        if (getXmlAttr(tag, 'w:type') === 'default') {
          defaultRef = {
            start: match.index,
            end: match.index + tag.length,
            full: tag,
          };
          break;
        }
      }

      const allocatePartAndRel = (): { partPath: string; rid: string } => {
        const partPath = nextPartPath([...names, ...additions.keys()], kind);
        const rid = nextRelId(rels);
        relsXml = insertBeforeClose(
          relsXml,
          '</Relationships>',
          `<Relationship Id="${rid}" Type="${relType}" Target="${partPath.slice('word/'.length)}"/>`
        );
        rels = listRelationships(relsXml);
        return { partPath, rid };
      };

      let partPath: string;
      let existingPartXml: string | undefined;
      let partWasExisting = false;
      let newReferenceTag: string | null = null;

      if (defaultRef) {
        const rid = getXmlAttr(defaultRef.full, 'r:id') ?? '';
        const rel = rels.find(
          (entry) => entry.id === rid && entry.type === relType
        );
        if (rel) {
          const resolved = resolveWordTarget(rel.target);
          if (names.includes(resolved)) {
            partPath = resolved;
            existingPartXml = zip.readText(resolved);
            partWasExisting = true;
          } else {
            partPath = resolved;
          }
        } else {
          const allocated = allocatePartAndRel();
          partPath = allocated.partPath;
          newReferenceTag = setXmlAttr(defaultRef.full, 'r:id', allocated.rid);
        }
      } else {
        const allocated = allocatePartAndRel();
        partPath = allocated.partPath;
        const refXml = `<${refTagName} w:type="default" r:id="${allocated.rid}"/>`;
        if (/^<w:sectPr\b[^>]*\/\s*>$/.test(sectPrXml.trim())) {
          sectPrXml = sectPrXml
            .trim()
            .replace(/\/\s*>$/, `>${refXml}</w:sectPr>`);
        } else {
          const open = /^<w:sectPr\b[^>]*>/.exec(sectPrXml)?.[0];
          if (!open) return '主节 sectPr XML 缺少开始标签';
          sectPrXml = open + refXml + sectPrXml.slice(open.length);
        }
      }

      if (newReferenceTag && defaultRef) {
        sectPrXml =
          sectPrXml.slice(0, defaultRef.start) +
          newReferenceTag +
          sectPrXml.slice(defaultRef.end);
      }

      const partXml = buildHeaderFooterPartXml(kind, text, existingPartXml);
      if (partWasExisting) {
        replacements.set(partPath, Buffer.from(partXml, 'utf8'));
      } else {
        additions.set(partPath, Buffer.from(partXml, 'utf8'));
      }
      contentTypesXml = ensureContentType(
        contentTypesXml,
        partPath,
        contentType
      );
      changedKinds.push(kind === 'header' ? '页眉' : '页脚');
      return null;
    };

    if (typeof header === 'string') {
      const error = applyKind('header', header);
      if (error) return { ok: false, reason: error };
    }
    if (typeof footer === 'string') {
      const error = applyKind('footer', footer);
      if (error) return { ok: false, reason: error };
    }

    const newBody = hasBodySectPr
      ? body.bodyXml.slice(0, sectPrRange!.start) +
        sectPrXml +
        body.bodyXml.slice(sectPrRange!.end)
      : body.bodyXml + sectPrXml;
    const newDoc =
      docXml.slice(0, body.bodyStart) + newBody + docXml.slice(body.bodyClose);
    replacements.set('word/document.xml', Buffer.from(newDoc, 'utf8'));
    replacements.set(
      '[Content_Types].xml',
      Buffer.from(contentTypesXml, 'utf8')
    );
    if (relsExisted) {
      replacements.set(relsPath, Buffer.from(relsXml, 'utf8'));
    } else {
      additions.set(relsPath, Buffer.from(relsXml, 'utf8'));
    }

    const out = mutateZipEntries(buffer, { replacements, additions });
    return {
      ok: true,
      buffer: out,
      summary: `已设置文档${changedKinds.join('与')}文本（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置页眉页脚失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
