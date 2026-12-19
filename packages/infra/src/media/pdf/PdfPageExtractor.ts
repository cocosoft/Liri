// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PdfPageExtractor — PDF 页面提取为图片
 *
 * 使用 pdftoppm (poppler-utils) 将 PDF 页面渲染为 JPEG 图片。
 * 若 pdftoppm 不可用，回退到 pdf.js 纯 JS 方案。
 *
 * 参照 cc_code backend/utils/pdf.ts
 */

import { getLogger } from '@openliri/infra/monitoring';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { PDF_RENDER_TEMP_TTL_MS } from '@openliri/infra/constants';
import { resolveTempDir } from '@openliri/infra/environment';
import { findExecutableInPath } from '../doc/officeRenderAdapter';

const logger = getLogger('media:pdf-extractor');

/** 异步执行（阻塞源收敛 2026-10-04，台账 V-2）：pdftoppm 超时 60s，原 `execSync` 会同步阻塞到结束 */
const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options?: {
    timeout?: number;
    windowsHide?: boolean;
    encoding?: BufferEncoding;
  }
) => Promise<{ stdout: string; stderr: string }>;

/** 提取的单页图片 */
export interface ExtractedPage {
  pageNumber: number;
  imagePath: string;
  format: string;
  width?: number;
  height?: number;
}

/** 提取选项 */
export interface PdfExtractOptions {
  /** 起始页码（从 1 开始） */
  startPage?: number;
  /** 结束页码 */
  endPage?: number;
  /** DPI（默认 100） */
  dpi?: number;
  /** 输出格式（默认 jpeg） */
  format?: 'jpeg' | 'png';
  /** 最大 PDF 文件大小（字节，默认 100MB） */
  maxFileSize?: number;
}

const DEFAULT_MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

/**
 * 清理过期的 PDF 渲染临时页目录（OFF-12：成功页临时产物 TTL）。
 *
 * 目录布局：`<temp>/pdf-pages/<uuid>/`；删除 mtime 早于 `maxAgeMs` 的目录。
 * 返回删除的目录数；单个目录清理失败不阻断其它目录（best-effort）。
 */
export function cleanupExpiredPdfRenderPages(
  maxAgeMs: number = PDF_RENDER_TEMP_TTL_MS,
  nowMs: number = Date.now()
): number {
  const baseDir = path.join(resolveTempDir(), 'pdf-pages');
  if (!fs.existsSync(baseDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(baseDir, entry.name);
    try {
      const stat = fs.statSync(dirPath);
      if (nowMs - stat.mtimeMs < maxAgeMs) continue;
      fs.rmSync(dirPath, { recursive: true, force: true });
      removed++;
    } catch {
      // @ignore-catch — 单个临时目录清理失败不阻断其它目录/渲染
    }
  }
  return removed;
}

/**
 * 从 PDF 提取页面为图片
 * @param pdfPath PDF 文件路径
 * @param options 提取选项
 * @returns 提取的页面列表
 */
export async function extractPdfPages(
  pdfPath: string,
  options: PdfExtractOptions = {}
): Promise<ExtractedPage[]> {
  // 检查文件
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF 文件不存在: ${pdfPath}`);
  }

  const stat = fs.statSync(pdfPath);
  const maxSize = options.maxFileSize || DEFAULT_MAX_FILE_SIZE;
  if (stat.size > maxSize) {
    throw new Error(
      `PDF 文件过大: ${(stat.size / 1024 / 1024).toFixed(1)}MB，最大支持 ${(maxSize / 1024 / 1024).toFixed(0)}MB`
    );
  }

  const dpi = options.dpi || 100;
  const format = options.format || 'jpeg';
  // 机会式清理：过期页图目录不无限累积（成功页保留 TTL 供查看）
  try {
    const removed = cleanupExpiredPdfRenderPages();
    if (removed > 0) {
      logger.info('PdfPageExtractor · 已清理过期渲染临时目录', { removed });
    }
  } catch {
    // @ignore-catch — 清理旧临时目录失败不阻断本次提取
  }
  const outputDir = path.join(resolveTempDir(), 'pdf-pages', randomUUID());

  logger.info('PdfPageExtractor · 开始提取', {
    pdfPath,
    dpi,
    format,
    fileSize: `${(stat.size / 1024 / 1024).toFixed(1)}MB`,
  });

  // 尝试 pdftoppm
  try {
    return await extractWithPdfToPpm(pdfPath, outputDir, dpi, format, options);
  } catch (err) {
    logger.warn('PdfPageExtractor · pdftoppm 不可用，尝试 pdf.js', {
      error: (err as Error).message,
    });
    // 清理 pdftoppm 可能留下的半成品页面，避免回退 pdf.js 时混入/泄漏
    try {
      fs.rmSync(outputDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理临时目录失败不阻断回退
    }
    // 回退到 pdf.js（如果已安装）
    try {
      return await extractWithPdfJs(pdfPath, outputDir, dpi, format, options);
    } catch (err2) {
      try {
        fs.rmSync(outputDir, { recursive: true, force: true });
      } catch {
        // @ignore-catch — 失败路径清理不覆盖主错误
      }
      throw new Error(
        `PDF 页面提取失败：pdftoppm 和 pdf.js 均不可用。${(err2 as Error).message}`
      );
    }
  }
}

/** 使用 pdftoppm 提取（cc_code 方案） */
async function extractWithPdfToPpm(
  pdfPath: string,
  outputDir: string,
  dpi: number,
  format: string,
  options: PdfExtractOptions
): Promise<ExtractedPage[]> {
  fs.mkdirSync(outputDir, { recursive: true });

  const outputPrefix = path.join(outputDir, 'page');

  const args: string[] = [`-r`, String(dpi), `-${format}`];

  if (options.startPage) args.push('-f', String(options.startPage));
  if (options.endPage) args.push('-l', String(options.endPage));

  args.push(pdfPath, outputPrefix);

  // 参数数组直传（不拼接 shell 字符串，防路径特殊字符注入）
  const binary = findExecutableInPath('pdftoppm') ?? 'pdftoppm';
  try {
    await execFileAsync(binary, args, { timeout: 60000, windowsHide: true });
  } catch (err) {
    // 检测密码保护
    const stderr =
      (err as { stderr?: Buffer | string })?.stderr?.toString() || '';
    if (stderr.includes('password') || stderr.includes('encrypted')) {
      throw new Error('PDF 文件受密码保护，无法提取页面');
    }
    throw new Error(`pdftoppm 执行失败: ${stderr || (err as Error).message}`);
  }

  // 收集输出文件并按页码数值升序（避免 page-10 排在 page-2 前面）
  return fs
    .readdirSync(outputDir)
    .filter((f) => f.startsWith('page-'))
    .map((f) => {
      const match = f.match(/page-(\d+)/);
      return {
        pageNumber: match ? parseInt(match[1], 10) : 0,
        imagePath: path.join(outputDir, f),
        format: path.extname(f).replace('.', ''),
      };
    })
    .sort((a, b) => a.pageNumber - b.pageNumber);
}

/** 使用 pdf.js 提取（纯 JS 回退方案） */
async function extractWithPdfJs(
  pdfPath: string,
  outputDir: string,
  dpi: number,
  format: string,
  options: PdfExtractOptions
): Promise<ExtractedPage[]> {
  // 动态导入 pdf.js（使用 legacy 构建，与 PdfConverter 保持一致）
  let pdfjsModule: unknown;
  try {
    pdfjsModule = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    throw new Error('pdf.js 未安装。运行: bun add pdfjs-dist');
  }
  const lib = pdfjsModule as unknown as Record<string, Function>;
  const canvasOps = (lib.OPS ?? {}) as unknown as Record<string, number>;
  const GlobalWorkerOptions = (lib.GlobalWorkerOptions ?? {}) as unknown as {
    workerSrc?: string;
  };

  // R1/J3：显式指定 worker + 注入 @napi-rs/canvas 工厂与兼容参数——
  // Bun/Node 下 pdfjs 对图像型 PDF 的 worker 解码/回传不可靠（曾致渲染全透明→黑图），
  // 此配置尽力走主线程路径并避免 worker 崩溃噪音；仍失败时由下方空绘检测显式抛错。
  try {
    GlobalWorkerOptions.workerSrc =
      require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  } catch {
    // worker 解析失败不阻断（pdfjs 内部回退）
  }
  // U-25（2026-10-17）：`@napi-rs/canvas` 为**可选依赖**（平台原生二进制，安装可能失败）。
  // 缺依赖时给出可执行出路，不抛裸 `Cannot find module`。
  interface CanvasLike {
    getContext(type: '2d'): {
      getImageData(
        x: number,
        y: number,
        width: number,
        height: number
      ): { data: Uint8ClampedArray };
    };
  }
  let createCanvas: (width: number, height: number) => CanvasLike;
  try {
    ({ createCanvas } = (await import('@napi-rs/canvas')) as {
      createCanvas: (width: number, height: number) => CanvasLike;
    });
  } catch (err) {
    throw new Error(
      `PDF 页面渲染依赖 @napi-rs/canvas 不可用（可选依赖；安装失败或当前平台无预编译包）。运行: bun add @napi-rs/canvas。原始错误: ${String(err)}`
    );
  }
  const canvasFactory = {
    create(width: number, height: number) {
      const canvas = createCanvas(
        Math.max(1, Math.floor(width)),
        Math.max(1, Math.floor(height))
      );
      return { canvas, context: canvas.getContext('2d') };
    },
    reset(ctx: unknown, width: number, height: number) {
      const c = (ctx as { canvas: { width: number; height: number } }).canvas;
      c.width = Math.max(1, Math.floor(width));
      c.height = Math.max(1, Math.floor(height));
    },
    destroy() {
      // @napi-rs/canvas 无需显式释放
    },
  };

  fs.mkdirSync(outputDir, { recursive: true });

  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await (
    lib.getDocument({
      data,
      canvasFactory,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
    }) as unknown as {
      promise: Promise<Record<string, unknown>>;
    }
  ).promise;
  const pdoc = doc as unknown as Record<string, unknown>;

  const totalPages = pdoc.numPages as number;
  const startPage = Math.max(1, options.startPage || 1);
  const endPage = Math.min(totalPages, options.endPage || totalPages);

  const pages: ExtractedPage[] = [];
  const scale = dpi / 72;

  // Canvas 使用 @napi-rs/canvas 或 node-canvas（需要运行时支持）
  for (let i = startPage; i <= endPage; i++) {
    const page = (await (pdoc.getPage as Function)(i)) as unknown as Record<
      string,
      Function
    >;
    const viewport = (page.getViewport as Function)({
      scale,
    }) as unknown as Record<string, unknown>;

    const width = Math.floor(viewport.width as number) || 1;
    const height = Math.floor(viewport.height as number) || 1;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    await (page.render as Function)({ canvasContext: ctx, viewport });

    // R1/J3：图像页空绘检测——pdfjs 在 Bun 下对图像型 PDF 可能解析不出图片对象，
    // render 返回但画布全透明（转 JPEG 即全黑）。含图像 op 却几乎没有不透明像素 → 判定渲染失败。
    let opList: { fnArray: number[] } | null = null;
    try {
      opList = (await (page.getOperatorList as Function)()) as {
        fnArray: number[];
      };
    } catch {
      opList = null;
    }
    const hasImageOp =
      opList !== null &&
      opList.fnArray.some(
        (fn) =>
          fn === canvasOps.paintImageXObject ||
          fn === canvasOps.paintInlineImageXObject
      );
    if (hasImageOp) {
      let opaquePixels = 0;
      let sampled = 0;
      const imgData = ctx.getImageData(0, 0, width, height) as {
        data: Uint8ClampedArray;
      };
      const step = Math.max(1, Math.floor(Math.min(width, height) / 64));
      for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
          if (imgData.data[(y * width + x) * 4 + 3] > 0) opaquePixels++;
          sampled++;
        }
      }
      if (opaquePixels / Math.max(1, sampled) < 0.005) {
        throw new Error(
          `pdf.js 渲染第 ${i} 页图像失败：未绘制出内容（图像对象解码/回传在 Bun/Node 下不可用）。` +
            '请安装 poppler-utils（提供 pdftoppm）以保证 R1 扫描件 OCR 的页渲染可用。'
        );
      }
    }
    page.cleanup?.();

    const ext = format === 'png' ? 'png' : 'jpg';
    const imagePath = path.join(
      outputDir,
      `page-${String(i).padStart(2, '0')}.${ext}`
    );

    const buffer = (
      canvas as unknown as { toBuffer: (type: string) => Buffer }
    ).toBuffer(format === 'png' ? 'image/png' : 'image/jpeg');
    fs.writeFileSync(imagePath, buffer);

    pages.push({
      pageNumber: i,
      imagePath,
      format: ext,
      width: viewport.width as number,
      height: viewport.height as number,
    });
  }

  return pages;
}
