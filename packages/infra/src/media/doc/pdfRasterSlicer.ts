// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 由 JPEG 渲染页组装最小 PDF（用于 `/v1/doc/print` / 导出 PDF 的页范围切片）。
 *
 * 为什么不直接复制原 PDF 的页对象：仓库当前没有 PDF 写入库，PDF 内部对象引用图
 * （共享字体/图片/内容流）复制成本高且易产出损坏文件；这里改为按页渲染为 JPEG 后
 * 嵌入 `DCTDecode` 图像 XObject，版面与打印件一致，输出页范围可预期。
 * 代价：切片结果为栅格化页面（文字不可选中），已在设计文档如实登记。
 */

export interface JpegPdfPage {
  /** 单页 JPEG 字节（RGB） */
  jpeg: Buffer;
  /** 渲染分辨率（用于把像素尺寸换算为 PDF 点尺寸，默认 144） */
  dpi: number;
}

const FALLBACK_DPI = 144;

/** 解析 JPEG 的 SOF 段读取像素宽高（不依赖图像库） */
export function readJpegDimensions(
  jpeg: Buffer
): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = jpeg[offset + 1]!;
    // 独立标记（无长度字段）
    if (
      marker === 0x01 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) break;
    const length = jpeg.readUInt16BE(offset + 2);
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      const height = jpeg.readUInt16BE(offset + 5);
      const width = jpeg.readUInt16BE(offset + 7);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += 2 + length;
  }
  return null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 将一组 JPEG 页面组装为可按页查看/打印的 PDF */
export function buildPdfFromJpegPages(pages: readonly JpegPdfPage[]): Buffer {
  if (pages.length === 0) {
    throw new Error('至少需要一页 JPEG 才能组装 PDF');
  }

  const prepared = pages.map((page, index) => {
    const dims = readJpegDimensions(page.jpeg);
    if (!dims) {
      throw new Error(`第 ${index + 1} 页不是有效 JPEG，无法嵌入 PDF`);
    }
    const dpi = page.dpi > 0 ? page.dpi : FALLBACK_DPI;
    const widthPt = round2((dims.width * 72) / dpi);
    const heightPt = round2((dims.height * 72) / dpi);
    const content = Buffer.from(
      `q\n${widthPt} 0 0 ${heightPt} 0 0 cm\n/Im0 Do\nQ\n`,
      'latin1'
    );
    return { ...dims, widthPt, heightPt, content, jpeg: page.jpeg };
  });

  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (part: Buffer | string): void => {
    const buf =
      typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    chunks.push(buf);
    offset += buf.length;
  };

  const totalObjects = 2 + prepared.length * 3;
  const offsets = new Array<number>(totalObjects + 1).fill(0);
  const place = (id: number, ...body: Array<Buffer | string>): void => {
    offsets[id] = offset;
    push(`${id} 0 obj\n`);
    for (const part of body) push(part);
    push('\nendobj\n');
  };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  place(1, '<< /Type /Catalog /Pages 2 0 R >>');

  const pageIds = prepared.map((_, i) => 3 + i * 3);
  place(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${prepared.length} >>`
  );

  for (let i = 0; i < prepared.length; i++) {
    const page = prepared[i]!;
    const pageId = 3 + i * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    place(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.widthPt} ${page.heightPt}] ` +
        `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    place(
      contentId,
      `<< /Length ${page.content.length} >>\nstream\n`,
      page.content,
      'endstream'
    );
    place(
      imageId,
      `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`,
      page.jpeg,
      '\nendstream'
    );
  }

  const xrefStart = offset;
  push(`xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`);
  for (let id = 1; id <= totalObjects; id++) {
    push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  );

  return Buffer.concat(chunks);
}
