import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * CanvasTool
 * 画布操作工具 — 支持创建画布、绘制图形/文字/图片、导出多格式
 *
 * 渲染管线：Sharp (基础 + 格式转换) + SVG 层 (图形/文字/路径)
 * 实例生命周期：canvasId → CanvasInstance 注册表，15 分钟无操作自动清理
 */

import path from 'path';
import fs from 'fs';
import os from 'os';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import {
  isPathWithin,
  resolveOutputDir,
  resolvePyappHome,
  resolveProjectRoot,
} from '@openliri/infra/environment';
import { ImageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolFailureKind,
} from '@openliri/infra/utils/toolContract';
import { CanvasInstance } from './CanvasInstance';
import type { CanvasElement, ExportOptions } from './CanvasInstance';

const logger = getLogger('tools:canvas');

/**
 * §8.7（2026-12-01）：统一失败出口。
 *
 * 此前各出口直接返回 `{success:false,error}` 且无 `failureKind` ⇒ 事件层空归因
 * （历史 canvas 2 条）。这里只补分类，形状与文案不变。
 */
function canvasFailure(
  message: string,
  failureKind: ToolFailureKind = 'tool_error'
): ToolResult {
  return { success: false, error: message, failureKind };
}

/** 画布实例自动清理间隔 (ms) */
const CANVAS_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
/** 画布实例空闲 TTL (ms) — 15 分钟无操作则销毁 */
const INSTANCE_IDLE_TTL_MS = 15 * 60 * 1000;

/**
 * 路径白名单验证
 * 仅允许访问 ~/.pyapp/ 和项目目录下的路径，防止任意文件读取
 */
function isValidImagePath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  // Issue #1010：使用带路径边界与 Windows 大小写归一化的 isPathWithin，
  // 避免 `<pyappHome>_evil` 这类兄弟目录被 startsWith 前缀误放行。
  const allowedRoots = [
    resolvePyappHome(), // ~/.pyapp/
    resolveProjectRoot(), // 项目目录
    os.tmpdir(), // 系统临时目录（跨工具传递中间产物）
  ];
  return allowedRoots.some((root) => isPathWithin(root, resolved));
}

/** issue #2437：image 元素/src 统一白名单 + 常规文件 + 栅格格式校验 */
function validateRasterImageSource(
  src: unknown
):
  | { ok: true; path: string }
  | { ok: false; message: string; failureKind?: ToolFailureKind } {
  if (typeof src !== 'string' || src.length === 0) {
    return {
      ok: false,
      message: 'image element requires a non-empty string src path',
    };
  }
  if (!isValidImagePath(src)) {
    return {
      ok: false,
      message:
        'Access denied: image path is not in the allowed directories. Only paths under ~/.pyapp/, project directory, and temp are allowed.',
      failureKind: 'workspace_escape',
    };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(src);
  } catch {
    return {
      ok: false,
      message: `Import source file not found or inaccessible: ${src}`,
      failureKind: 'not_found',
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      message:
        'Import source must be a regular raster image file (png/jpeg/webp); directories are not supported.',
    };
  }
  const detected = new ImageFormatDetector().detectFormatFromFile(src);
  if (!detected || !['png', 'jpeg', 'webp'].includes(detected.format)) {
    return {
      ok: false,
      message: `Unsupported image format: only raster png/jpeg/webp can be used (detected: ${detected?.format ?? 'unknown'}); an SVG cannot be imported as an image element.`,
    };
  }
  return { ok: true, path: src };
}

/** 支持的画布操作 */
export interface CanvasOperation {
  action: 'create' | 'draw' | 'text' | 'clear' | 'export' | 'import';
  canvasId?: string;
  width?: number;
  height?: number;
  backgroundColor?: string;
  elements?: CanvasElement[];
  format?: 'png' | 'jpeg' | 'webp' | 'svg';
  quality?: number;
  /** 导出文件路径（可选，需位于 ~/.pyapp/、项目目录或系统临时目录），不指定则自动生成到 ~/.pyapp/output/images/ */
  outputPath?: string;
}

/** 画布操作结果 */
export interface CanvasResult {
  canvasId: string;
  width: number;
  height: number;
  elementCount: number;
  outputPath?: string;
  format: string;
}

/** 全局画布实例注册表 (canvasId → CanvasInstance) */
const canvasRegistry = new Map<string, CanvasInstance>();

/** 定时清理器句柄 */
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 启动定时清理器
 * 每 5 分钟扫描注册表，销毁空闲超过 15 分钟的实例
 */
function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    let cleaned = 0;
    for (const [id, instance] of canvasRegistry) {
      if (now - instance['lastAccessedAt'] > INSTANCE_IDLE_TTL_MS) {
        canvasRegistry.delete(id);
        cleaned += 1;
      }
    }
    if (cleaned > 0) {
      logger.info('CanvasTool · 自动清理空闲实例', {
        cleaned,
        remaining: canvasRegistry.size,
      });
    }
  }, CANVAS_CLEANUP_INTERVAL_MS);
  // 允许进程退出（不阻止事件循环）
  if (
    cleanupTimer &&
    typeof cleanupTimer === 'object' &&
    'unref' in cleanupTimer
  ) {
    (
      cleanupTimer as ReturnType<typeof setInterval> & { unref(): void }
    ).unref();
  }
}

/**
 * 输出图片的持久化路径
 * @param canvasId 画布 ID
 * @param format 文件格式
 */
function resolveOutputPath(canvasId: string, format: string): string {
  const ext = format === 'jpeg' ? 'jpg' : format;
  const outputDir = resolveOutputDir();
  const imagesDir = path.join(outputDir, 'images');
  if (!fs.existsSync(imagesDir)) {
    fs.mkdirSync(imagesDir, { recursive: true });
  }
  return path.join(imagesDir, `${canvasId}_${Date.now()}.${ext}`);
}

/**
 * U-03（2026-10-19）：`canvas` 的**模型可见出参结构**（JSON Schema），
 * 与 `CanvasResult` 逐字段对齐（`outputPath` 仅 export 分支出现）。
 */
const CANVAS_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    canvasId: { type: 'string', description: '画布实例 ID' },
    width: { type: 'number', description: '画布宽度（像素）' },
    height: { type: 'number', description: '画布高度（像素）' },
    elementCount: { type: 'number', description: '当前元素数量' },
    outputPath: { type: 'string', description: '导出文件路径（export 分支）' },
    format: { type: 'string', description: '导出格式（如 png/jpeg）' },
  },
  required: ['canvasId', 'width', 'height', 'elementCount', 'format'],
};

export class CanvasTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.canvas;

  description =
    'Create and manipulate visual canvases. Supports drawing shapes (rect, circle, line, path), ' +
    'text, image import, and exporting to PNG/JPEG/WebP/SVG. Use when the user asks to create ' +
    'a diagram, draw on an image, add text annotations, or build a visual composition. ' +
    'Use create to start, then chain draw/text, and export to produce the final image.\n\n' +
    'Elements structure (each element in the "elements" array):\n' +
    '  - type: "rect"|"circle"|"line"|"text"|"image"|"path" (required)\n' +
    '  - x, y: position coordinates (required, number)\n' +
    '  - width, height: for rect/image (optional, number)\n' +
    '  - radius: for circle (optional, number)\n' +
    '  - fillColor, strokeColor: CSS color values (optional)\n' +
    '  - strokeWidth: line width (optional, number)\n' +
    '  - text: text content for text elements (optional)\n' +
    '  - fontSize: font size for text (optional, number, default 16)\n' +
    '  - opacity: 0.0-1.0 (optional)\n' +
    '  - points: array of {x,y} for line/path elements (optional)\n' +
    'Example: { type: "rect", x: 10, y: 20, width: 100, height: 50, fillColor: "#4A90D9" }\n\n' +
    // P1-3（2026-11-28，真机 session_mwz477wj251057474e）：能力边界必须写明 ——
    // 该轮模型拿 canvas 去"导入 SVG 再导出 PNG"，连续 4 次失败（import 需 image 元素；
    // 导出时 SVG 解码不被 sharp 支持），并因此把整轮拖进渲染器试错。
    'Capability boundary: image elements must be RASTER files (png/jpeg/webp); ' +
    'an SVG file cannot be imported as an image element, and exporting a canvas that ' +
    'embeds SVG data fails with "unsupported image format". ' +
    'To CREATE an SVG use image_svg_generate; to convert an existing SVG use the image ' +
    'tool (action=convert), not canvas.';

  /** U-03（2026-10-19）：模型可见出参结构（canvasId/尺寸/元素数/导出路径） */
  override outputJsonSchema = CANVAS_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: ['create', 'draw', 'text', 'clear', 'export', 'import'],
      description: 'Canvas operation: create(canvas) → draw/text → export',
      required: true,
    },
    {
      name: 'canvasId',
      type: 'string',
      description:
        'Canvas instance ID. Required for draw/text/clear/export, returned by create.',
      required: false,
    },
    {
      name: 'width',
      type: 'number',
      description: 'Canvas width in pixels (1-8192; default 800)',
      required: false,
      minimum: 1,
      maximum: 8192,
    },
    {
      name: 'height',
      type: 'number',
      description: 'Canvas height in pixels (1-8192; default 600)',
      required: false,
      minimum: 1,
      maximum: 8192,
    },
    {
      name: 'backgroundColor',
      type: 'string',
      description: 'Background color (hex, e.g. #ffffff)',
      required: false,
    },
    {
      name: 'elements',
      type: 'array',
      description:
        'Array of canvas elements to draw. Each element must have type (rect|circle|line|text|image|path) and x,y coordinates. ' +
        'Optional per type: rect needs width/height; circle needs radius; text needs text content; line/path needs points array [{x,y},...]. ' +
        'Example: [{type:"rect",x:10,y:20,width:100,height:50,fillColor:"#4A90D9"}]',
      required: false,
    },
    {
      name: 'format',
      type: 'string',
      enum: ['png', 'jpeg', 'webp', 'svg'],
      description: 'Output format',
      required: false,
      default: 'png',
    },
    {
      name: 'quality',
      type: 'number',
      description: 'Output quality (1-100)',
      required: false,
      default: 90,
    },
    {
      name: 'outputPath',
      type: 'string',
      description:
        'Custom output file path (optional; must be under ~/.pyapp/, project directory, or system temp). If not specified, auto-generates to ~/.pyapp/output/images/',
      required: false,
    },
  ];

  async execute(
    input: CanvasOperation,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    try {
      ensureCleanupTimer();

      switch (input.action) {
        case 'create':
          return await this.handleCreate(input);
        case 'draw':
          return this.handleDraw(input);
        case 'text':
          return this.handleText(input);
        case 'clear':
          return this.handleClear(input);
        case 'export':
          return await this.handleExport(input);
        case 'import':
          return await this.handleImport(input);
        default:
          return canvasFailure(`Unknown action: ${input.action}`);
      }
    } catch (error) {
      await handleError(error, {
        module: 'tools:canvas',
        action: input.action,
      });
      const msg = error instanceof Error ? error.message : String(error);
      return canvasFailure(`Canvas operation failed: ${msg}`);
    }
  }

  /** 创建新画布实例 */
  private async handleCreate(input: CanvasOperation): Promise<ToolResult> {
    const width = input.width ?? 800;
    const height = input.height ?? 600;
    // Issue #1663：宽高必须为有限整数，NaN/小数/字符串不得绕过范围比较
    if (
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 8192 ||
      height > 8192
    ) {
      return canvasFailure('Width and height must be 1-8192');
    }

    const instance = new CanvasInstance({
      width,
      height,
      backgroundColor: input.backgroundColor,
    });
    canvasRegistry.set(instance.canvasId, instance);
    instance.touch();

    logger.info('CanvasTool · 创建画布', {
      canvasId: instance.canvasId,
      width,
      height,
    });

    const result: CanvasResult = {
      canvasId: instance.canvasId,
      width,
      height,
      elementCount: 0,
      format: 'png',
    };
    return {
      success: true,
      data: result,
      output: `Canvas created: ${result.canvasId} (${width}x${height}). Use this canvasId for subsequent draw/text/export operations.`,
    };
  }

  /** 在画布上绘制图形元素 */
  private handleDraw(input: CanvasOperation): ToolResult {
    const instance = this.getOrError(input.canvasId);
    if (!instance) return this.noInstanceError(input.canvasId);

    const elements = input.elements ?? [];
    for (const elem of elements) {
      if (elem?.type === 'image') {
        const checked = validateRasterImageSource(elem.src);
        if (!checked.ok) {
          return canvasFailure(checked.message, checked.failureKind);
        }
      }
    }
    const validElements = elements.filter(
      (e) =>
        e.type &&
        typeof e.x === 'number' &&
        !isNaN(e.x) &&
        typeof e.y === 'number' &&
        !isNaN(e.y)
    );
    const skipped = elements.length - validElements.length;
    if (skipped > 0) {
      logger.warn('CanvasTool · 过滤无效元素', {
        canvasId: input.canvasId,
        skipped,
        total: elements.length,
      });
    }
    instance.addElements(validElements);

    const result: CanvasResult = {
      canvasId: instance.canvasId,
      width: instance.width,
      height: instance.height,
      elementCount: instance.elementCount,
      format: 'png',
    };
    return {
      success: true,
      data: result,
      output: `Drew ${validElements.length} element(s) on canvas ${instance.canvasId} (total: ${instance.elementCount})${skipped > 0 ? `, skipped ${skipped} invalid` : ''}`,
    };
  }

  /** 在画布上绘制文字（便捷方法，等价于 draw + text element） */
  private handleText(input: CanvasOperation): ToolResult {
    const instance = this.getOrError(input.canvasId);
    if (!instance) return this.noInstanceError(input.canvasId);

    // 从 elements 中提取 text 类型元素，其余作为普通图形添加
    const elements = input.elements ?? [];
    for (const elem of elements) {
      if (elem?.type === 'image') {
        const checked = validateRasterImageSource(elem.src);
        if (!checked.ok) {
          return canvasFailure(checked.message, checked.failureKind);
        }
      }
    }
    const textElements = elements.filter((e) => e.type === 'text');
    const nonTextElements = elements.filter((e) => e.type !== 'text');

    if (textElements.length > 0) {
      instance.addElements(textElements);
    }
    if (nonTextElements.length > 0) {
      instance.addElements(nonTextElements);
    }

    const result: CanvasResult = {
      canvasId: instance.canvasId,
      width: instance.width,
      height: instance.height,
      elementCount: instance.elementCount,
      format: 'png',
    };
    return {
      success: true,
      data: result,
      output: `Added text to canvas ${instance.canvasId} (total elements: ${instance.elementCount})`,
    };
  }

  /** 清空画布上的所有元素 */
  private handleClear(input: CanvasOperation): ToolResult {
    const instance = this.getOrError(input.canvasId);
    if (!instance) return this.noInstanceError(input.canvasId);

    // Issue #1244：原地清空元素，保留 canvasId / 尺寸 / backgroundColor / 创建时间
    instance.clear();

    const result: CanvasResult = {
      canvasId: instance.canvasId,
      width: instance.width,
      height: instance.height,
      elementCount: instance.elementCount,
      format: 'png',
    };
    return {
      success: true,
      data: result,
      output: `Canvas ${instance.canvasId} cleared`,
    };
  }

  /** 导出画布为图片文件 */
  private async handleExport(input: CanvasOperation): Promise<ToolResult> {
    const instance = this.getOrError(input.canvasId);
    if (!instance) return this.noInstanceError(input.canvasId);

    const format = input.format ?? 'png';
    const quality = input.quality ?? 90;
    // issue #2342：quality 进入渲染前校验
    if (
      input.quality !== undefined &&
      (typeof input.quality !== 'number' ||
        !Number.isInteger(input.quality) ||
        input.quality < 1 ||
        input.quality > 100)
    ) {
      return canvasFailure('quality must be an integer between 1 and 100');
    }

    try {
      const buffer = await instance.export({
        format,
        quality,
      } as ExportOptions);
      const outputPath = input.outputPath
        ? path.resolve(input.outputPath)
        : resolveOutputPath(instance.canvasId, format);

      // Issue #1010：自定义 outputPath 与导入共用同一白名单，越界在写盘前拒绝。
      if (input.outputPath && !isValidImagePath(outputPath)) {
        logger.warn('CanvasTool · 导出路径不在白名单中', {
          outputPath,
        });
        return canvasFailure(
          'Access denied: outputPath is not in the allowed directories. Only paths under ~/.pyapp/, project directory, and temp are allowed.',
          'workspace_escape'
        );
      }

      // 确保输出目录存在
      const dir = path.dirname(outputPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(outputPath, buffer);

      const result: CanvasResult = {
        canvasId: instance.canvasId,
        width: instance.width,
        height: instance.height,
        elementCount: instance.elementCount,
        outputPath,
        format,
      };

      logger.info('CanvasTool · 导出画布', {
        canvasId: instance.canvasId,
        format,
        path: outputPath,
        size: buffer.length,
      });

      const sizeKB = (buffer.length / 1024).toFixed(1);
      return {
        success: true,
        data: result,
        output: `Canvas ${instance.canvasId} exported as ${format} (${sizeKB} KB, ${instance.elementCount} elements)\nPath: ${outputPath}`,
      };
    } catch (error) {
      await handleError(error, {
        module: 'tools:canvas',
        action: 'export',
      });
      const msg = error instanceof Error ? error.message : String(error);
      return canvasFailure(`Export failed: ${msg}`);
    }
  }

  /** 导入外部图片作为新画布 */
  private async handleImport(input: CanvasOperation): Promise<ToolResult> {
    if (!input.elements || input.elements.length === 0) {
      // P1-3：给出能力边界与正路（原文案只说"需要 image 元素"，模型只会换写法重试）
      return canvasFailure(
        'Import requires at least one image element with src (raster only: png/jpeg/webp). ' +
          'To create an SVG use image_svg_generate; to convert an SVG use the image tool (action=convert).'
      );
    }

    const imgElem = input.elements[0];
    if (!imgElem.src) {
      return canvasFailure(
        'Import requires element.src (file path to a raster png/jpeg/webp). ' +
          'SVG sources are not supported by canvas.'
      );
    }

    // 路径白名单与栅格格式安全检查（issue #2437 统一 helper）
    const checkedSource = validateRasterImageSource(imgElem.src);
    if (!checkedSource.ok) {
      if (checkedSource.failureKind === 'workspace_escape') {
        logger.warn('CanvasTool · 导入路径不在白名单中', {
          src: imgElem.src,
        });
      }
      return canvasFailure(checkedSource.message, checkedSource.failureKind);
    }

    try {
      // 读取图片尺寸
      const meta = await import('sharp').then((m) =>
        m.default(imgElem.src).metadata()
      );

      const width = meta.width ?? 800;
      const height = meta.height ?? 600;

      const instance = new CanvasInstance({
        width,
        height,
        backgroundColor: input.backgroundColor,
      });
      canvasRegistry.set(instance.canvasId, instance);

      // 将导入图片作为底层元素
      instance.addElements([
        {
          type: 'image',
          x: 0,
          y: 0,
          width,
          height,
          src: imgElem.src,
        },
      ]);

      const result: CanvasResult = {
        canvasId: instance.canvasId,
        width,
        height,
        elementCount: instance.elementCount,
        format: 'png',
      };
      return {
        success: true,
        data: result,
        output: `Image imported as canvas ${instance.canvasId} (${width}x${height})`,
      };
    } catch (error) {
      await handleError(error, { module: 'tools:canvas', action: 'import' });
      const msg = error instanceof Error ? error.message : String(error);
      return canvasFailure(`Import failed: ${msg}`);
    }
  }

  /** 获取画布实例或返回错误 */
  private getOrError(canvasId?: string): CanvasInstance | null {
    if (!canvasId) return null;
    return canvasRegistry.get(canvasId) ?? null;
  }

  /** 画布实例不存在的错误响应 */
  private noInstanceError(canvasId?: string): ToolResult {
    return canvasFailure(
      `Canvas instance not found: canvasId="${canvasId ?? 'undefined'}". Did you call 'create' first?`,
      'not_found'
    );
  }

  // ---- 渲染方法 ----

  override renderToolUseMessage(
    input: CanvasOperation,
    _options: { verbose: boolean }
  ): unknown {
    const parts = ['🎨 Canvas'];
    parts.push(`action=${input.action}`);
    if (input.canvasId)
      parts.push(`canvasId=${input.canvasId.slice(0, 16)}...`);
    if (input.width) parts.push(`width=${input.width}`);
    if (input.height) parts.push(`height=${input.height}`);
    if (input.format) parts.push(`format=${input.format}`);
    if (input.elements?.length) parts.push(`elements=${input.elements.length}`);
    return parts.join(' ');
  }

  override renderToolResultMessage(
    output: ToolResult,
    _progressMessages: unknown[],
    _options: { verbose: boolean }
  ): unknown {
    if (!output.success) return `❌ Canvas failed: ${output.error}`;
    const data = output.data as CanvasResult | undefined;
    if (!data) return '✅ Canvas completed';
    const pathInfo = data.outputPath ? ` → ${data.outputPath}` : '';
    return `✅ Canvas ${data.canvasId} (${data.width}x${data.height}, ${data.elementCount} elements, ${data.format})${pathInfo}`;
  }
}

export function createCanvasTool(): CanvasTool {
  return new CanvasTool();
}
