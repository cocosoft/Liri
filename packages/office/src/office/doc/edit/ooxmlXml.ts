/**
 * OOXML 文本与 ZIP 条目共享工具（原生编辑回退 / 模板占位符填充共用）。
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

export function rewriteZipEntries(
  buffer: Buffer,
  replacements: ReadonlyMap<string, Buffer>
): Buffer {
  const zip = ZipArchive.open(buffer);
  const names = zip.names();
  for (const targetName of replacements.keys()) {
    if (!names.includes(targetName)) {
      throw new Error(`OOXML 缺少条目：${targetName}`);
    }
  }
  const entries: ZipWriteEntry[] = names.map((name) => ({
    name,
    data: replacements.get(name) ?? zip.read(name),
  }));
  return buildZipArchive(entries);
}

export function rewriteZipEntry(
  buffer: Buffer,
  targetName: string,
  replacement: Buffer
): Buffer {
  return rewriteZipEntries(buffer, new Map([[targetName, replacement]]));
}
