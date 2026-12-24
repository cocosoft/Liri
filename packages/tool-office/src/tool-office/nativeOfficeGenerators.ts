/**
 * 原生 Office 生成器（officecli 不可用/失败时的回退实现）。
 *
 * 2026-12-19 Phase 0（OFF-04）：不再把 Markdown 表格/图片/粗体当普通段落：
 * - docx：标题/列表/段落/表格/图片（嵌入 media）+ 基础行内粗斜体/代码；
 * - xlsx：跳过 `|---|` 分隔行、保留空单元格列位、数字按数值、`=…` 按公式写 `<f>`；
 * - pptx：按 `---` 分页，支持要点/表格/图片（嵌入 media）；
 * - html：由统一块解析器生成，保留表格/列表/标题/图片/段落。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join, extname } from 'path';
import { deflateRawSync } from 'zlib';
import {
  DEFAULT_CN_FONT,
  LANG_PROFILES,
  cjkFontOf,
  type LangKey,
} from '@openliri/infra/system/i18n/languageProfiles';
import { getLogger } from '@openliri/infra/monitoring';
import {
  KATEX_CDN_BASE,
  MERMAID_CDN_MODULE_URL,
} from '@openliri/infra/media/doc/ooxmlNamespaces';
import {
  XLSX_NUMERIC_RE,
  latexToUnicode,
  mermaidToReadableLines,
  parseMarkdownBlocks,
  parsePptxSlides,
  parseSheetRows,
  stripMarkdownInline,
  type MarkdownImage,
  type MarkdownSlide,
} from './docMarkdown';
import { sanitizeOfficeFileName } from './officeFileNaming';

const logger = getLogger('tools:nativeOfficeGenerators');

// ─── ZIP / XML 基础工具 ───────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** XML 文本转义 */
export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

/** 手写最小 ZIP 打包（deflate 压缩） */
export function buildZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const crc = crc32(entry.data);
    const compressed = deflateRawSync(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(central);
  const centralStart = offset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralDir, eocd]);
}

function corePropsXml(title: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${xmlEscape(title)}</dc:title>
  <dc:creator>Liri AI</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:modified>
</cp:coreProperties>`;
}

function appPropsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Liri AI</Application>
</Properties>`;
}

// ─── 图片媒体辅助 ──────────────────────────────────────────────

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

interface EmbeddedImage {
  relId: string;
  mediaName: string;
  ext: string;
  mimeType: string;
  data: Buffer;
  alt: string;
  widthPx: number;
  heightPx: number;
}

function readImageDimensions(
  buffer: Buffer,
  ext: string
): { width: number; height: number } {
  try {
    if (ext === '.png' && buffer.length >= 24) {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
      };
    }
    if (ext === '.gif' && buffer.length >= 10) {
      return {
        width: buffer.readUInt16LE(6),
        height: buffer.readUInt16LE(8),
      };
    }
    if (ext === '.bmp' && buffer.length >= 26) {
      return {
        width: Math.abs(buffer.readInt32LE(18)),
        height: Math.abs(buffer.readInt32LE(22)),
      };
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buffer[offset + 1]!;
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          return {
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7),
          };
        }
        if (offset + 3 >= buffer.length) break;
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2) break;
        offset += 2 + length;
      }
    }
  } catch {
    // @ignore-catch — 图片头损坏时使用默认 4:3 尺寸
  }
  return { width: 800, height: 600 };
}

function loadImageAsset(
  image: MarkdownImage,
  relId: string,
  index: string | number
): EmbeddedImage | null {
  try {
    if (!existsSync(image.src)) return null;
    const ext = extname(image.src).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) return null;
    const data = readFileSync(image.src);
    if (data.length === 0) return null;
    const dims = readImageDimensions(data, ext);
    return {
      relId,
      mediaName: `image${index}${ext}`,
      ext: ext.slice(1),
      mimeType,
      data,
      alt: image.alt || `image${index}`,
      widthPx: dims.width || 800,
      heightPx: dims.height || 600,
    };
  } catch {
    // @ignore-catch — 图片缺失/不可读时由调用方写占位文字
    return null;
  }
}

// ─── 原生 docx ─────────────────────────────────────────────────

interface InlineSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  br?: boolean;
}

function tokenizeInline(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const re =
    /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|~~[^~\n]+~~|!?\[[^\]\n]+\]\([^)\n]+\)|\$\$[^$\n]+\$\$|\$[^$\n]+\$|\n)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      segments.push({ text: text.slice(last, match.index) });
    }
    const token = match[0];
    if (token === '\n') {
      segments.push({ text: '', br: true });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      segments.push({ text: token.slice(2, -2), bold: true });
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      segments.push({ text: token.slice(2, -2), strike: true });
    } else if (token.startsWith('`') && token.endsWith('`')) {
      segments.push({ text: token.slice(1, -1), code: true });
    } else if (token.startsWith('$')) {
      const formula = token.startsWith('$$')
        ? token.slice(2, -2)
        : token.slice(1, -1);
      segments.push({ text: latexToUnicode(formula), italic: true });
    } else if (token.includes('](')) {
      const linkMatch = token.match(/^!?\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        segments.push({ text: linkMatch[1]! });
      } else {
        segments.push({ text: token });
      }
    } else {
      segments.push({ text: token.slice(1, -1), italic: true });
    }
    last = re.lastIndex;
  }
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments;
}

function inlineRunsXml(text: string, baseBold = false): string {
  return tokenizeInline(text)
    .map((seg) => {
      if (seg.br) return '<w:r><w:br/></w:r>';
      const props: string[] = [];
      if (seg.code) {
        props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
      }
      if (baseBold || seg.bold) props.push('<w:b/>');
      if (seg.italic) props.push('<w:i/>');
      if (seg.strike) props.push('<w:strike/>');
      const rPr = props.length > 0 ? `<w:rPr>${props.join('')}</w:rPr>` : '';
      return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(seg.text)}</w:t></w:r>`;
    })
    .join('');
}

function docxTableXml(rows: string[][]): string {
  const colCount = Math.max(1, ...rows.map((row) => row.length));
  const cellWidth = Math.max(800, Math.floor(9000 / colCount));
  const gridCols = Array.from(
    { length: colCount },
    () => `<w:gridCol w:w="${cellWidth}"/>`
  ).join('');
  const border = (side: string) =>
    `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
  const trs = rows
    .map((row, rowIndex) => {
      const cells = Array.from({ length: colCount }, (_, colIndex) => {
        const value = row[colIndex] ?? '';
        const runs = inlineRunsXml(value, rowIndex === 0);
        return `<w:tc><w:tcPr><w:tcW w:w="${cellWidth}" w:type="dxa"/></w:tcPr>${
          runs ? `<w:p>${runs}</w:p>` : '<w:p/>'
        }</w:tc>`;
      }).join('');
      return `<w:tr>${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${border('top')}${border('left')}${border('bottom')}${border('right')}${border('insideH')}${border('insideV')}</w:tblBorders></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${trs}</w:tbl>`;
}

function docxImageParagraphXml(image: EmbeddedImage, docPrId: number): string {
  const cx = 5_400_000; // 15cm
  const ratio =
    image.widthPx > 0 && image.heightPx > 0
      ? image.heightPx / image.widthPx
      : 0.75;
  const cy = Math.max(600_000, Math.round(cx * ratio));
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${docPrId}" name="Picture ${docPrId}" descr="${xmlEscape(image.alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${docPrId}" name="Picture ${docPrId}" descr="${xmlEscape(image.alt)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${image.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

/** 原生 docx 代码块：等宽字体 + 浅灰底，逐行保留缩进。 */
function docxCodeBlockXml(text: string): string {
  const lines = text.replace(/\r/g, '').split('\n');
  return lines
    .map((line) => {
      const runs = line
        ? `<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r>`
        : `<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Consolas"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr><w:t xml:space="preserve"></w:t></w:r>`;
      return `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F4F4F4"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>${runs}</w:p>`;
    })
    .join('');
}

/** 原生 docx 块级公式 / 流程图降级行：居中排版，无原始 Markdown 围栏/美元符。 */
function docxCenteredLinesXml(
  lines: readonly string[],
  italic = false
): string {
  return lines
    .map(
      (line) =>
        `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>${italic ? '<w:i/>' : ''}</w:rPr><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r></w:p>`
    )
    .join('');
}

export function createNativeDocx(
  title: string,
  content: string,
  outputDir: string,
  options?: { fontName?: string; fontSize?: number; language?: LangKey }
): { fileName: string; filePath: string } {
  const safeName = sanitizeOfficeFileName(title);
  const fileName = `${safeName}.docx`;
  const filePath = join(outputDir, fileName);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const bodySizeHalf = Math.max(
    16,
    Math.min(144, Math.round((options?.fontSize ?? 10.5) * 2))
  );
  const lang = options?.language;
  const latinFont =
    options?.fontName ??
    (lang ? LANG_PROFILES[lang]?.fontName : undefined) ??
    DEFAULT_CN_FONT;
  const eastFont =
    options?.fontName ?? (lang ? cjkFontOf(lang) : DEFAULT_CN_FONT);
  const fontRpr = `<w:rFonts w:ascii="${xmlEscape(latinFont)}" w:hAnsi="${xmlEscape(latinFont)}" w:eastAsia="${xmlEscape(eastFont)}" w:cs="${xmlEscape(latinFont)}"/>`;
  const langRpr = lang ? `<w:lang w:val="${xmlEscape(lang)}"/>` : '';

  const bodyParts: string[] = [];
  const mediaEntries: ZipEntry[] = [];
  const imageRels: string[] = [];
  const imageExtensions = new Set<string>();
  let imageIndex = 0;
  let docPrId = 1;

  for (const block of parseMarkdownBlocks(content)) {
    if (block.type === 'heading') {
      bodyParts.push(
        `<w:p><w:pPr><w:pStyle w:val="Heading${block.level}"/></w:pPr>${inlineRunsXml(block.text)}</w:p>`
      );
    } else if (block.type === 'paragraph') {
      const runs = inlineRunsXml(block.text);
      bodyParts.push(runs ? `<w:p>${runs}</w:p>` : '<w:p/>');
    } else if (block.type === 'list') {
      block.items.forEach((item, idx) => {
        const prefix = block.ordered ? `${idx + 1}. ` : '• ';
        bodyParts.push(`<w:p>${inlineRunsXml(prefix + item)}</w:p>`);
      });
    } else if (block.type === 'table') {
      bodyParts.push(docxTableXml(block.rows));
    } else if (block.type === 'image') {
      imageIndex++;
      const relId = `RImg${imageIndex}`;
      const embedded = loadImageAsset(block.image, relId, imageIndex);
      if (embedded) {
        mediaEntries.push({
          name: `word/media/${embedded.mediaName}`,
          data: embedded.data,
        });
        imageRels.push(
          `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="/word/media/${embedded.mediaName}"/>`
        );
        imageExtensions.add(embedded.ext);
        bodyParts.push(docxImageParagraphXml(embedded, docPrId++));
      } else {
        logger.warn('原生 docx：图片无法嵌入，写入占位文字', {
          src: block.image.src,
        });
        bodyParts.push(
          `<w:p>${inlineRunsXml(`[图片无法嵌入：${block.image.alt || block.image.src}]`)}</w:p>`
        );
      }
    } else if (block.type === 'hr') {
      bodyParts.push(`<w:p>${inlineRunsXml('────────────────')}</w:p>`);
    } else if (block.type === 'code') {
      bodyParts.push(docxCodeBlockXml(block.text));
    } else if (block.type === 'math') {
      bodyParts.push(
        docxCenteredLinesXml([latexToUnicode(block.text) || block.text], true)
      );
    } else if (block.type === 'mermaid') {
      const readable = mermaidToReadableLines(block.text);
      bodyParts.push(
        docxCenteredLinesXml(readable.length > 0 ? readable : [block.text])
      );
    }
  }

  if (bodyParts.length === 0) {
    bodyParts.push(
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${inlineRunsXml(title)}</w:p>`
    );
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
${bodyParts.join('\n')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const imageTypeDefaults = Array.from(imageExtensions)
    .map(
      (ext) =>
        `  <Default Extension="${ext}" ContentType="${IMAGE_MIME_BY_EXT[`.${ext}`] ?? 'application/octet-stream'}"/>`
    )
    .join('\n');
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageTypeDefaults}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr>${fontRpr}<w:sz w:val="${bodySizeHalf}"/><w:szCs w:val="${bodySizeHalf}"/>${langRpr}</w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr>${fontRpr}<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/>${langRpr}</w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/></w:pPr><w:rPr>${fontRpr}<w:b/><w:sz w:val="28"/><w:szCs w:val="28"/>${langRpr}</w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/></w:pPr><w:rPr>${fontRpr}<w:b/><w:sz w:val="24"/><w:szCs w:val="24"/>${langRpr}</w:rPr></w:style>
</w:styles>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="/word/styles.xml"/>${imageRels.join('')}</Relationships>`;

  const zipBuffer = buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf-8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf-8') },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(corePropsXml(title), 'utf-8'),
    },
    { name: 'docProps/app.xml', data: Buffer.from(appPropsXml(), 'utf-8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf-8') },
    {
      name: 'word/_rels/document.xml.rels',
      data: Buffer.from(docRels, 'utf-8'),
    },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf-8') },
    ...mediaEntries,
  ]);

  writeFileSync(filePath, zipBuffer);
  logger.info('原生 docx 生成成功（fallback）', {
    fileName,
    size: zipBuffer.length,
  });
  return { fileName, filePath };
}

// ─── 原生 xlsx ─────────────────────────────────────────────────

function columnName(index: number): string {
  let name = '';
  let n = index;
  while (n >= 0) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

function sanitizeSheetName(title: string): string {
  return title.replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet1';
}

export function createNativeXlsx(
  title: string,
  content: string,
  outputDir: string,
  options?: { language?: LangKey }
): { fileName: string; filePath: string } {
  const safeName = sanitizeOfficeFileName(title);
  const fileName = `${safeName}.xlsx`;
  const filePath = join(outputDir, fileName);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const sheetName = sanitizeSheetName(title);
  const rows = parseSheetRows(content);
  const xlsxFont = options?.language
    ? (LANG_PROFILES[options.language]?.fontName ?? DEFAULT_CN_FONT)
    : DEFAULT_CN_FONT;

  const sheetRowsXml = rows
    .map((row, rowIndex) => {
      const rowNumber = rowIndex + 1;
      const styleAttr = row.bold ? ' s="1"' : '';
      const cells = row.cells
        .map((rawCell, colIndex) => {
          const cell = rawCell.trim();
          if (cell === '') return '';
          const ref = `${columnName(colIndex)}${rowNumber}`;
          if (cell.startsWith('=') && cell.length > 1) {
            // 以空字符串缓存保留公式节点（不写占位 0，避免预览显示错误结果）；
            // Excel 打开时按 workbook.calcPr(fullCalcOnLoad=1) 重算，预览端如实提示「公式无结果」。
            return `<c r="${ref}"${styleAttr} t="str"><f>${xmlEscape(cell.slice(1))}</f><v></v></c>`;
          }
          if (XLSX_NUMERIC_RE.test(cell)) {
            return `<c r="${ref}"${styleAttr}><v>${cell}</v></c>`;
          }
          return `<c r="${ref}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(cell)}</t></is></c>`;
        })
        .join('');
      return cells ? `<row r="${rowNumber}">${cells}</row>` : '';
    })
    .join('');

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRowsXml}</sheetData>
</worksheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets>
  <calcPr calcId="0" fullCalcOnLoad="1"/>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="${xmlEscape(xlsxFont)}"/></font>
    <font><b/><sz val="11"/><name val="${xmlEscape(xlsxFont)}"/></font>
  </fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const zipBuffer = buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf-8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf-8') },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(corePropsXml(title), 'utf-8'),
    },
    { name: 'docProps/app.xml', data: Buffer.from(appPropsXml(), 'utf-8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf-8') },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(workbookRels, 'utf-8'),
    },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf-8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf-8') },
  ]);

  writeFileSync(filePath, zipBuffer);
  logger.info('原生 xlsx 生成成功（fallback）', {
    fileName,
    size: zipBuffer.length,
  });
  return { fileName, filePath };
}

// ─── 原生 pptx ─────────────────────────────────────────────────

function pptxTableXml(
  rows: string[][],
  startId: number,
  yEmu: number,
  langTag: string
): { xml: string; nextId: number } {
  const colCount = Math.max(1, ...rows.map((row) => row.length));
  const rowCount = rows.length;
  const totalWidth = 10_374_400;
  const colWidth = Math.floor(totalWidth / colCount);
  const rowHeight = Math.min(
    500_000,
    Math.floor(3_600_000 / Math.max(1, rowCount))
  );
  const grid = Array.from(
    { length: colCount },
    () => `<a:gridCol w="${colWidth}"/>`
  ).join('');
  const trs = rows
    .map((row, rowIndex) => {
      const cells = Array.from({ length: colCount }, (_, colIndex) => {
        const text = row[colIndex] ?? '';
        const bold = rowIndex === 0 ? ' b="1"' : '';
        return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="${xmlEscape(langTag)}" sz="1400"${bold}/><a:t>${xmlEscape(text)}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
      }).join('');
      return `<a:tr h="${rowHeight}">${cells}</a:tr>`;
    })
    .join('');
  return {
    xml: `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${startId}" name="Table ${startId}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="914400" y="${yEmu}"/><a:ext cx="${totalWidth}" cy="${rowHeight * Math.max(1, rowCount)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${grid}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
    nextId: startId + 1,
  };
}

function pptxPictureXml(
  image: EmbeddedImage,
  startId: number,
  yEmu: number
): string {
  const cx = 7_000_000;
  const cy = pptxPictureHeight(image);
  return `<p:pic><p:nvPicPr><p:cNvPr id="${startId}" name="Picture ${startId}" descr="${xmlEscape(image.alt)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${image.relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="1500000" y="${yEmu}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

const PPTX_SLIDE_HEIGHT_EMU = 6_858_000;
const PPTX_TITLE_X = 914_400;
const PPTX_TITLE_Y = 457_200;
const PPTX_TITLE_WIDTH = 10_374_400;
const PPTX_TITLE_HEIGHT = 1_371_600;
const PPTX_CONTENT_X = 914_400;
const PPTX_CONTENT_Y = 2_286_000;
const PPTX_CONTENT_WIDTH = 10_374_400;
const PPTX_CONTENT_BOTTOM = PPTX_SLIDE_HEIGHT_EMU - 120_000;
const PPTX_CONTENT_MAX_HEIGHT = PPTX_CONTENT_BOTTOM - PPTX_CONTENT_Y;
const PPTX_VISUAL_GAP = 110_000;

function pptxTextUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1 : 0.55;
  }
  return units;
}

/** 估算段落高度（EMU），用于纵向排布避免文本与表格/图片重叠 */
function estimatePptxParagraphHeight(text: string, fontPt: number): number {
  const usablePt = PPTX_CONTENT_WIDTH / 12700;
  const unitsPerLine = Math.max(8, usablePt / fontPt);
  const lines = Math.max(1, Math.ceil(pptxTextUnits(text) / unitsPerLine));
  return Math.round(lines * fontPt * 1.5 * 12700) + 20_000;
}

function pptxTableHeight(rows: string[][]): number {
  const rowCount = Math.max(1, rows.length);
  const rowHeight = Math.min(500_000, Math.floor(3_600_000 / rowCount));
  return rowHeight * rowCount;
}

function pptxPictureHeight(asset: EmbeddedImage): number {
  const cx = 7_000_000;
  const ratio =
    asset.widthPx > 0 && asset.heightPx > 0
      ? asset.heightPx / asset.widthPx
      : 0.75;
  return Math.max(800_000, Math.min(3_000_000, Math.round(cx * ratio)));
}

interface PptxBodyItem {
  xml: string;
  height: number;
}

interface PptxVisualItem {
  kind: 'table' | 'image';
  height: number;
  y: number;
  table?: string[][];
  asset?: EmbeddedImage;
}

interface PptxLayoutPage {
  bodyItems: PptxBodyItem[];
  visuals: PptxVisualItem[];
}

function renderPptxSlideXml(
  titleText: string,
  page: PptxLayoutPage,
  langTag: string
): string {
  const bodyHeight = page.bodyItems.reduce((sum, item) => sum + item.height, 0);
  const bodyParagraphs =
    page.bodyItems.length > 0
      ? page.bodyItems.map((item) => item.xml).join('')
      : null;
  const contentXml = bodyParagraphs
    ? `<p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="${PPTX_CONTENT_X}" y="${PPTX_CONTENT_Y}"/><a:ext cx="${PPTX_CONTENT_WIDTH}" cy="${Math.max(300_000, bodyHeight)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${bodyParagraphs}</p:txBody>
      </p:sp>`
    : '';
  const shapes: string[] = [];
  let nextId = 4;
  for (const visual of page.visuals) {
    if (visual.kind === 'table' && visual.table) {
      const result = pptxTableXml(visual.table, nextId, visual.y, langTag);
      shapes.push(result.xml);
      nextId = result.nextId;
    } else if (visual.kind === 'image' && visual.asset) {
      shapes.push(pptxPictureXml(visual.asset, nextId, visual.y));
      nextId++;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="${PPTX_TITLE_X}" y="${PPTX_TITLE_Y}"/><a:ext cx="${PPTX_TITLE_WIDTH}" cy="${PPTX_TITLE_HEIGHT}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="${xmlEscape(langTag)}" sz="3200" b="1"/><a:t>${xmlEscape(titleText)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      ${contentXml}
      ${shapes.join('\n')}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

/**
 * 把一页 Markdown 内容排布为一页或多页 PPTX：
 * - 正文/代码/公式/流程图文本按估算高度累计，超出可用高度则换页；
 * - 表格与图片排在正文下方，放不下时另起一页，避免与文本重叠。
 */
function buildPptxSlideLayouts(
  slide: MarkdownSlide,
  index: number,
  langTag: string,
  imageAssets: Map<MarkdownImage, EmbeddedImage>
): string[] {
  const baseTitle = stripMarkdownInline(slide.title) || `第 ${index} 页`;
  const bodyItems: PptxBodyItem[] = [];
  const pushParagraph = (text: string, fontPt: number, runXml: string) => {
    bodyItems.push({
      xml: `<a:p>${runXml}<a:t xml:space="preserve">${xmlEscape(text)}</a:t></a:r></a:p>`,
      height: estimatePptxParagraphHeight(text, fontPt),
    });
  };
  for (const line of slide.lines) {
    const text = stripMarkdownInline(line);
    pushParagraph(
      text,
      18,
      `<a:r><a:rPr lang="${xmlEscape(langTag)}" sz="1800"/>`
    );
  }
  for (const block of slide.codeBlocks) {
    for (const codeLine of block.text.replace(/\r/g, '').split('\n')) {
      pushParagraph(
        codeLine,
        14,
        `<a:r><a:rPr lang="${xmlEscape(langTag)}" sz="1400"><a:latin typeface="Consolas"/><a:ea typeface="Consolas"/></a:rPr>`
      );
    }
  }
  for (const equation of slide.equations) {
    bodyItems.push({
      xml: `<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="${xmlEscape(langTag)}" sz="1800" i="1"><a:latin typeface="Cambria Math"/></a:rPr><a:t>${xmlEscape(latexToUnicode(equation) || equation)}</a:t></a:r></a:p>`,
      height: estimatePptxParagraphHeight(
        latexToUnicode(equation) || equation,
        18
      ),
    });
  }
  for (const diagram of slide.diagrams) {
    for (const line of mermaidToReadableLines(diagram)) {
      pushParagraph(
        line,
        16,
        `<a:r><a:rPr lang="${xmlEscape(langTag)}" sz="1600"/>`
      );
    }
  }

  const pages: PptxLayoutPage[] = [];
  const newPage = (): PptxLayoutPage => {
    const page: PptxLayoutPage = { bodyItems: [], visuals: [] };
    pages.push(page);
    return page;
  };
  if (bodyItems.length === 0) newPage();
  let currentPage = pages[0] ?? newPage();
  let bodyUsed = 0;
  for (const item of bodyItems) {
    if (
      currentPage.bodyItems.length > 0 &&
      bodyUsed + item.height > PPTX_CONTENT_MAX_HEIGHT
    ) {
      currentPage = newPage();
      bodyUsed = 0;
    }
    currentPage.bodyItems.push(item);
    bodyUsed += item.height;
  }

  const visuals: Array<Omit<PptxVisualItem, 'y'>> = [];
  for (const table of slide.tables) {
    visuals.push({ kind: 'table', height: pptxTableHeight(table), table });
  }
  for (const image of slide.images) {
    const asset = imageAssets.get(image);
    if (asset) {
      visuals.push({ kind: 'image', height: pptxPictureHeight(asset), asset });
    }
  }
  if (visuals.length > 0) {
    let page = pages[pages.length - 1] ?? newPage();
    const pageBodyHeight = (p: PptxLayoutPage) =>
      p.bodyItems.reduce((sum, item) => sum + item.height, 0);
    let cursorY =
      PPTX_CONTENT_Y +
      pageBodyHeight(page) +
      (page.bodyItems.length > 0 ? PPTX_VISUAL_GAP : 0);
    for (const visual of visuals) {
      if (
        cursorY + visual.height > PPTX_CONTENT_BOTTOM &&
        (page.bodyItems.length > 0 || page.visuals.length > 0)
      ) {
        page = newPage();
        cursorY = PPTX_CONTENT_Y;
      }
      page.visuals.push({ ...visual, y: cursorY });
      cursorY += visual.height + PPTX_VISUAL_GAP;
    }
  }
  if (pages.length === 0) newPage();

  return pages.map((page, pageIndex) =>
    renderPptxSlideXml(
      pageIndex === 0 ? baseTitle : `${baseTitle}（续）`,
      page,
      langTag
    )
  );
}

export function countPptxSlideEntries(buffer: Buffer): number {
  const names =
    buffer.toString('latin1').match(/ppt\/slides\/slide\d+\.xml/g) ?? [];
  return new Set(names).size;
}

export function countPptxSlides(filePath: string): number {
  return countPptxSlideEntries(readFileSync(filePath));
}

export function createNativePptx(
  title: string,
  content: string,
  outputDir: string,
  options?: { language?: LangKey }
): { fileName: string; filePath: string } {
  const safeName = sanitizeOfficeFileName(title);
  const fileName = `${safeName}.pptx`;
  const filePath = join(outputDir, fileName);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const lang = options?.language;
  const pptxLatin = lang
    ? (LANG_PROFILES[lang]?.fontName ?? DEFAULT_CN_FONT)
    : 'Arial';
  const pptxEast = lang ? cjkFontOf(lang) : DEFAULT_CN_FONT;
  const langTag = lang ? (LANG_PROFILES[lang]?.langTag ?? lang) : 'zh-CN';

  const slides = parsePptxSlides(content);
  const slideEntries: ZipEntry[] = [];
  const mediaEntries: ZipEntry[] = [];
  const mediaExtensions = new Set<string>();
  const slideIdLst: string[] = [];
  const slideRelsLst: string[] = [];
  let totalSlideCount = 0;

  slides.forEach((slide, i) => {
    const sourceIndex = i + 1;
    const imageAssets = new Map<MarkdownImage, EmbeddedImage>();
    const slideRels: string[] = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];
    let imageCounter = 0;
    for (const image of slide.images) {
      imageCounter++;
      const relId = `rId${imageCounter + 1}`;
      const embedded = loadImageAsset(
        image,
        relId,
        `${sourceIndex}_${imageCounter}`
      );
      if (!embedded) continue;
      mediaEntries.push({
        name: `ppt/media/${embedded.mediaName}`,
        data: embedded.data,
      });
      mediaExtensions.add(embedded.ext);
      slideRels.push(
        `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${embedded.mediaName}"/>`
      );
      imageAssets.set(image, embedded);
    }

    const slideXmls = buildPptxSlideLayouts(
      slide,
      sourceIndex,
      langTag,
      imageAssets
    );
    for (const slideXml of slideXmls) {
      totalSlideCount += 1;
      const n = totalSlideCount;
      slideEntries.push({
        name: `ppt/slides/slide${n}.xml`,
        data: Buffer.from(slideXml, 'utf-8'),
      });
      slideEntries.push({
        name: `ppt/slides/_rels/slide${n}.xml.rels`,
        data: Buffer.from(
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${slideRels.join('\n')}
</Relationships>`,
          'utf-8'
        ),
      });
      slideIdLst.push(`<p:sldId id="${255 + n}" r:id="rId${1 + n}"/>`);
      slideRelsLst.push(
        `<Relationship Id="rId${1 + n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`
      );
    }
  });

  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${slideIdLst.join('')}</p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;

  const presentationRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${slideRelsLst.join('')}
</Relationships>`;

  const slideMasterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
  <p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr/></p:bodyStyle><p:otherStyle/></p:txStyles>
</p:sldMaster>`;

  const slideMasterRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

  const slideLayoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj">
  <p:cSld name="Content"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp></p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;

  const slideLayoutRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="${xmlEscape(pptxLatin)}"/><a:ea typeface="${xmlEscape(pptxEast)}"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="${xmlEscape(pptxLatin)}"/><a:ea typeface="${xmlEscape(pptxEast)}"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="25400" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="38100" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

  const imageTypeDefaults = Array.from(mediaExtensions)
    .map(
      (ext) =>
        `  <Default Extension="${ext}" ContentType="${IMAGE_MIME_BY_EXT[`.${ext}`] ?? 'application/octet-stream'}"/>`
    )
    .join('\n');
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageTypeDefaults}
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  ${Array.from(
    { length: totalSlideCount },
    (_, i) =>
      `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
  ).join('')}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const zipBuffer = buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf-8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf-8') },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(corePropsXml(title), 'utf-8'),
    },
    { name: 'docProps/app.xml', data: Buffer.from(appPropsXml(), 'utf-8') },
    {
      name: 'ppt/presentation.xml',
      data: Buffer.from(presentationXml, 'utf-8'),
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: Buffer.from(presentationRels, 'utf-8'),
    },
    {
      name: 'ppt/slideMasters/slideMaster1.xml',
      data: Buffer.from(slideMasterXml, 'utf-8'),
    },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      data: Buffer.from(slideMasterRels, 'utf-8'),
    },
    {
      name: 'ppt/slideLayouts/slideLayout1.xml',
      data: Buffer.from(slideLayoutXml, 'utf-8'),
    },
    {
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      data: Buffer.from(slideLayoutRels, 'utf-8'),
    },
    { name: 'ppt/theme/theme1.xml', data: Buffer.from(themeXml, 'utf-8') },
    ...slideEntries,
    ...mediaEntries,
  ]);

  writeFileSync(filePath, zipBuffer);
  const slideCount = countPptxSlideEntries(zipBuffer);
  if (slideCount === 0) {
    try {
      unlinkSync(filePath);
    } catch {
      // @ignore-catch — 清理空壳文件失败不掩盖主错误
    }
    throw new Error('原生 pptx 生成失败：产物不含任何幻灯片');
  }
  logger.info('原生 pptx 生成成功（fallback）', {
    fileName,
    slideCount,
    size: zipBuffer.length,
  });
  return { fileName, filePath };
}

// ─── 原生 html ─────────────────────────────────────────────────

function htmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function findHtmlInlineMathEnd(text: string, start: number): number {
  const first = text[start + 1];
  if (first === undefined || /\s/.test(first)) return -1;
  for (let j = start + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === '\n') return -1;
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === '$') {
      if (j === start + 1) return -1;
      if (/\s/.test(text[j - 1]!)) return -1;
      const next = text[j + 1];
      if (next !== undefined && /[0-9]/.test(next)) return -1;
      return j + 1;
    }
  }
  return -1;
}

/** 行内 Markdown → HTML（粗斜体/删除线/行内代码/链接/图片/公式，带 HTML 转义）。 */
function renderInlineHtml(text: string): string {
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    if (ch === '\n') {
      out += '<br/>';
      i++;
      continue;
    }
    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close !== -1) {
        out += `<code>${htmlEscape(text.slice(i + 1, close))}</code>`;
        i = close + 1;
        continue;
      }
    }
    if (ch === '$') {
      if (text[i + 1] === '$') {
        const close = text.indexOf('$$', i + 2);
        if (close !== -1) {
          const formula = text.slice(i + 2, close).trim();
          out += `<span class="math-inline" data-tex="${htmlEscape(formula)}"><span class="math-fallback">${htmlEscape(latexToUnicode(formula) || formula)}</span></span>`;
          i = close + 2;
          continue;
        }
      } else {
        const end = findHtmlInlineMathEnd(text, i);
        if (end !== -1) {
          const formula = text.slice(i + 1, end - 1);
          out += `<span class="math-inline" data-tex="${htmlEscape(formula)}"><span class="math-fallback">${htmlEscape(latexToUnicode(formula) || formula)}</span></span>`;
          i = end;
          continue;
        }
      }
    }
    if (text.startsWith('![', i)) {
      const match = text
        .slice(i)
        .match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/);
      if (match) {
        out += `<img src="${htmlEscape(match[2]!)}" alt="${htmlEscape(match[1] ?? '')}"/>`;
        i += match[0].length;
        continue;
      }
    }
    if (ch === '[') {
      const match = text
        .slice(i)
        .match(/^\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/);
      if (match) {
        out += `<a href="${htmlEscape(match[2]!)}">${renderInlineHtml(match[1]!)}</a>`;
        i += match[0].length;
        continue;
      }
    }
    if (text.startsWith('**', i)) {
      const close = text.indexOf('**', i + 2);
      if (close !== -1) {
        out += `<strong>${renderInlineHtml(text.slice(i + 2, close))}</strong>`;
        i = close + 2;
        continue;
      }
    }
    if (text.startsWith('~~', i)) {
      const close = text.indexOf('~~', i + 2);
      if (close !== -1) {
        out += `<del>${renderInlineHtml(text.slice(i + 2, close))}</del>`;
        i = close + 2;
        continue;
      }
    }
    if (ch === '*') {
      const close = text.indexOf('*', i + 1);
      if (close > i + 1) {
        out += `<em>${renderInlineHtml(text.slice(i + 1, close))}</em>`;
        i = close + 1;
        continue;
      }
    }
    let j = i + 1;
    while (j < len && !'`$![*~\n'.includes(text[j]!)) j++;
    out += htmlEscape(text.slice(i, j));
    i = j;
  }
  return out;
}

function markdownToHtmlBody(markdown: string): {
  html: string;
  hasMath: boolean;
  hasMermaid: boolean;
} {
  const out: string[] = [];
  let hasMath = false;
  let hasMermaid = false;
  for (const block of parseMarkdownBlocks(markdown)) {
    if (block.type === 'heading') {
      out.push(
        `<h${block.level}>${renderInlineHtml(block.text)}</h${block.level}>`
      );
    } else if (block.type === 'paragraph') {
      out.push(`<p>${renderInlineHtml(block.text)}</p>`);
    } else if (block.type === 'list') {
      const tag = block.ordered ? 'ol' : 'ul';
      out.push(
        `<${tag}>${block.items.map((item) => `<li>${renderInlineHtml(item)}</li>`).join('')}</${tag}>`
      );
    } else if (block.type === 'table') {
      const rows = block.rows;
      const colCount = Math.max(1, ...rows.map((row) => row.length));
      const pad = (row: string[]) =>
        Array.from({ length: colCount }, (_, i) =>
          renderInlineHtml(row[i] ?? '')
        );
      const [header, ...body] = rows;
      const headCells = header ? pad(header) : [];
      out.push(
        `<table><thead><tr>${headCells.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body
          .map(
            (row) =>
              `<tr>${pad(row)
                .map((c) => `<td>${c}</td>`)
                .join('')}</tr>`
          )
          .join('')}</tbody></table>`
      );
    } else if (block.type === 'image') {
      out.push(
        `<p><img src="${htmlEscape(block.image.src)}" alt="${htmlEscape(block.image.alt)}"/></p>`
      );
    } else if (block.type === 'hr') {
      out.push('<hr/>');
    } else if (block.type === 'code') {
      out.push(
        `<pre><code class="language-${htmlEscape(block.language)}">${htmlEscape(block.text)}</code></pre>`
      );
    } else if (block.type === 'math') {
      hasMath = true;
      out.push(
        `<div class="math-display" data-tex="${htmlEscape(block.text)}"><span class="math-fallback">${htmlEscape(latexToUnicode(block.text) || block.text)}</span></div>`
      );
    } else if (block.type === 'mermaid') {
      hasMermaid = true;
      const readable =
        mermaidToReadableLines(block.text).join('\n') || block.text;
      const safeSource = block.text.replace(/<\/script/gi, '<\\/script');
      out.push(
        `<div class="mermaid"><pre class="mermaid-fallback">${htmlEscape(readable)}</pre><script type="text/plain" class="mermaid-src">${safeSource}</script></div>`
      );
    }
  }
  const html = out.join('\n');
  if (!hasMath && /class="math-(?:inline|display)"/.test(html)) hasMath = true;
  return { html, hasMath, hasMermaid };
}

export function createNativeHtml(
  title: string,
  content: string,
  outputDir: string,
  options?: { language?: LangKey }
): { fileName: string; filePath: string } {
  const safeName = sanitizeOfficeFileName(title);
  const fileName = `${safeName}.html`;
  const filePath = join(outputDir, fileName);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const lang = options?.language;
  const langTag = lang ? (LANG_PROFILES[lang]?.langTag ?? lang) : 'zh-CN';
  const latinFont =
    (lang ? LANG_PROFILES[lang]?.fontName : undefined) ?? DEFAULT_CN_FONT;
  const eastFont = lang ? cjkFontOf(lang) : DEFAULT_CN_FONT;
  const { html: body, hasMath, hasMermaid } = markdownToHtmlBody(content);
  const mathAssets = hasMath
    ? `<link rel="stylesheet" href="${KATEX_CDN_BASE}/dist/katex.min.css"/>
<script>
window.__renderRichMath = function () {
  if (!window.katex) return;
  document.querySelectorAll('[data-tex]').forEach(function (el) {
    try {
      window.katex.render(el.getAttribute('data-tex') || '', el, {
        displayMode: el.classList.contains('math-display'),
        throwOnError: false
      });
    } catch (e) { /* @ignore-catch — KaTeX 渲染失败保留 Unicode 回退文本 */ }
  });
};
</script>
<script defer src="${KATEX_CDN_BASE}/dist/katex.min.js" onload="window.__renderRichMath()"></script>`
    : '';
  const mermaidAssets = hasMermaid
    ? `<script type="module">
try {
  const mermaid = (await import('${MERMAID_CDN_MODULE_URL}')).default;
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
  document.querySelectorAll('.mermaid').forEach(async function (el) {
    const srcEl = el.querySelector('.mermaid-src');
    const fallbackEl = el.querySelector('.mermaid-fallback');
    const src = srcEl ? srcEl.textContent || '' : el.textContent || '';
    try {
      const rendered = await mermaid.render('liri-mmd-' + Math.random().toString(36).slice(2), src);
      if (fallbackEl) fallbackEl.outerHTML = rendered.svg;
      else el.innerHTML = rendered.svg;
    } catch (e) { /* @ignore-catch — mermaid 渲染失败保留可读回退文本 */ }
  });
} catch (e) { /* @ignore-catch — CDN/脚本不可用时保留静态回退 */ }
</script>`
    : '';
  const html = `<!DOCTYPE html>
<html lang="${htmlEscape(langTag)}">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>${htmlEscape(title)}</title>
<style>
body { font-family: ${xmlEscape(latinFont)}, "Liberation Serif", ${xmlEscape(eastFont)}, "Noto Serif CJK SC", serif; font-size: 12px; line-height: 1.8; color: #333; max-width: 800px; margin: 40px auto; padding: 0 20px; }
h1 { font-size: 22px; border-bottom: 2px solid #4f81bd; padding-bottom: 8px; }
h2 { font-size: 18px; }
h3 { font-size: 15px; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; }
th, td { border: 1px solid #ccc; padding: 6px 10px; text-align: left; }
th { background: #f0f4f8; }
ul, ol { padding-left: 24px; }
hr { border: none; border-top: 1px solid #ddd; margin: 16px 0; }
img { max-width: 100%; height: auto; }
pre { background: #f6f8fa; border: 1px solid #e1e4e8; border-radius: 6px; padding: 12px; overflow-x: auto; line-height: 1.5; }
code { font-family: Consolas, "Courier New", monospace; font-size: 0.92em; }
p code, li code, td code { background: #f0f2f5; padding: 1px 4px; border-radius: 3px; }
.math-display { display: block; text-align: center; margin: 14px 0; }
.mermaid { text-align: center; margin: 16px 0; white-space: pre-wrap; }
.mermaid-fallback { display: inline-block; text-align: left; background: #f6f8fa; border: 1px solid #e1e4e8; border-radius: 6px; padding: 10px 14px; margin: 0; }
</style>
${mathAssets}
</head>
<body>
${body}
${mermaidAssets}
</body>
</html>`;
  writeFileSync(filePath, html, 'utf-8');
  logger.info('原生 html 生成成功', {
    fileName,
    size: Buffer.byteLength(html, 'utf-8'),
  });
  return { fileName, filePath };
}
