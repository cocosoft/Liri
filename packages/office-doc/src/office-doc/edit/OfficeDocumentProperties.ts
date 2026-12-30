/**
 * Office 文档属性元数据编辑（docx / xlsx / pptx 共用，原生 OOXML）。
 * 修改 docProps/core.xml 的标准 Dublin Core / Core Properties 元素，保留其余字段。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { rewriteZipEntries, xmlEscape } from './ooxmlXml';

export type OfficeDocumentPropertiesOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

interface MetadataSpec {
  propKey: string;
  element: string;
}

const METADATA_SPECS: readonly MetadataSpec[] = [
  { propKey: 'title', element: 'dc:title' },
  { propKey: 'author', element: 'dc:creator' },
  { propKey: 'subject', element: 'dc:subject' },
  { propKey: 'keywords', element: 'cp:keywords' },
  { propKey: 'description', element: 'dc:description' },
  { propKey: 'category', element: 'cp:category' },
];

function normalizeMetadataValue(
  propKey: string,
  raw: unknown
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (propKey === 'keywords' && Array.isArray(raw)) {
    if (raw.some((item) => typeof item !== 'string')) {
      return {
        ok: false,
        reason: 'keywords 数组元素必须是字符串',
      };
    }
    return {
      ok: true,
      value: raw
        .map((item) => item.trim())
        .filter(Boolean)
        .join(', '),
    };
  }
  return {
    ok: false,
    reason: `属性 ${propKey} 必须是字符串${propKey === 'keywords' ? '或字符串数组' : ''}`,
  };
}

function escapeTag(tag: string): string {
  return tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function setCoreElement(xml: string, element: string, value: string): string {
  const escapedTag = escapeTag(element);
  const paired = new RegExp(
    `<${escapedTag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escapedTag}>`
  );
  const next = `<${element}>${xmlEscape(value)}</${element}>`;
  if (paired.test(xml)) {
    return xml.replace(paired, next);
  }
  const selfClosing = new RegExp(`<${escapedTag}(?:\\s[^>]*)?\\/>`);
  if (selfClosing.test(xml)) {
    return xml.replace(selfClosing, next);
  }
  const rootClose = /<\/(?:[A-Za-z0-9_]+:)?coreProperties\s*>/.exec(xml);
  if (!rootClose) {
    throw new Error('docProps/core.xml 缺少 coreProperties 根节点');
  }
  return (
    xml.slice(0, rootClose.index) + `  ${next}\n` + xml.slice(rootClose.index)
  );
}

/**
 * 更新文档属性元数据（props 至少提供一项）：
 * title / author / subject / keywords / description / category。
 */
export function setOfficeDocumentMetadata(
  buffer: Buffer,
  format: string,
  props: Record<string, unknown>
): OfficeDocumentPropertiesOutcome {
  try {
    if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx') {
      return { ok: false, reason: `文档属性编辑暂不支持 ${format} 格式` };
    }
    const entries = new Map<string, string>();
    for (const spec of METADATA_SPECS) {
      const raw = props[spec.propKey];
      if (raw === undefined) continue;
      const normalized = normalizeMetadataValue(spec.propKey, raw);
      if (!normalized.ok) return { ok: false, reason: normalized.reason };
      entries.set(spec.element, normalized.value);
    }
    if (entries.size === 0) {
      return {
        ok: false,
        reason:
          'set_metadata 至少需要提供 title / author / subject / keywords / description / category 之一',
      };
    }
    const zip = ZipArchive.open(buffer);
    const names = zip.names();
    if (!names.includes('docProps/core.xml')) {
      return { ok: false, reason: '文档缺少 docProps/core.xml，无法更新属性' };
    }
    let coreXml = zip.readText('docProps/core.xml');
    for (const [element, value] of entries) {
      coreXml = setCoreElement(coreXml, element, value);
    }
    const out = rewriteZipEntries(
      buffer,
      new Map([['docProps/core.xml', Buffer.from(coreXml, 'utf8')]])
    );
    const updatedKeys = METADATA_SPECS.filter((spec) =>
      entries.has(spec.element)
    ).map((spec) => spec.propKey);
    return {
      ok: true,
      buffer: out,
      summary: `文档属性已更新：${updatedKeys.join('、')}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `文档属性更新失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
