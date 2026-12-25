/**
 * OOXML 文本与 ZIP 条目共享工具（原生编辑回退 / 模板占位符填充 / 文档属性与结构编辑共用）。
 */
import {
  buildZipArchive,
  ZipArchive,
  type ZipWriteEntry,
} from '@openliri/infra/media/doc/zipArchive';

export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#\d+);/g,
    (full, body: string) => {
      switch (body) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          if (body.startsWith('#x')) {
            const code = Number.parseInt(body.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          if (body.startsWith('#')) {
            const code = Number.parseInt(body.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          return full;
        }
      }
    }
  );
}

export interface ZipMutation {
  replacements?: ReadonlyMap<string, Buffer>;
  additions?: ReadonlyMap<string, Buffer>;
  removals?: ReadonlySet<string>;
}

export function mutateZipEntries(
  buffer: Buffer,
  mutation: ZipMutation
): Buffer {
  const zip = ZipArchive.open(buffer);
  const names = zip.names();
  const replacements = mutation.replacements ?? new Map<string, Buffer>();
  const additions = mutation.additions ?? new Map<string, Buffer>();
  const removals = mutation.removals ?? new Set<string>();
  for (const targetName of replacements.keys()) {
    if (!names.includes(targetName)) {
      throw new Error(`OOXML 缺少条目：${targetName}`);
    }
  }
  const entries: ZipWriteEntry[] = [];
  for (const name of names) {
    if (removals.has(name)) continue;
    entries.push({
      name,
      data: replacements.get(name) ?? zip.read(name),
    });
  }
  for (const [name, data] of additions) {
    if (!names.includes(name)) {
      entries.push({ name, data });
    }
  }
  return buildZipArchive(entries);
}

export function rewriteZipEntries(
  buffer: Buffer,
  replacements: ReadonlyMap<string, Buffer>
): Buffer {
  return mutateZipEntries(buffer, { replacements });
}

export function rewriteZipEntry(
  buffer: Buffer,
  targetName: string,
  replacement: Buffer
): Buffer {
  return rewriteZipEntries(buffer, new Map([[targetName, replacement]]));
}

export function addZipEntries(
  buffer: Buffer,
  additions: ReadonlyMap<string, Buffer>
): Buffer {
  return mutateZipEntries(buffer, { additions });
}

export function removeZipEntries(
  buffer: Buffer,
  removals: ReadonlySet<string>
): Buffer {
  return mutateZipEntries(buffer, { removals });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 读取 XML 开始标签中的属性值（已解码实体）。 */
export function getXmlAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(
    `\\b${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`
  );
  const match = re.exec(tag);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

/** 设置/替换 XML 开始标签中的属性值（值自动转义）。 */
export function setXmlAttr(tag: string, name: string, value: string): string {
  const pattern = new RegExp(
    `(\\s${escapeRegExp(name)}\\s*=\\s*)(?:"[^"]*"|'[^']*')`
  );
  const replacement = ` ${name}="${xmlEscape(value)}"`;
  if (pattern.test(tag)) {
    return tag.replace(pattern, replacement);
  }
  if (/\/\s*>$/.test(tag)) {
    return tag.replace(/\/\s*>$/, `${replacement}/>`);
  }
  return tag.replace(/>$/, `${replacement}>`);
}

/** 移除 XML 开始标签中的指定属性。 */
export function removeXmlAttr(tag: string, name: string): string {
  const pattern = new RegExp(
    `\\s${escapeRegExp(name)}\\s*=\\s*(?:"[^"]*"|'[^']*')`
  );
  return tag.replace(pattern, '');
}
