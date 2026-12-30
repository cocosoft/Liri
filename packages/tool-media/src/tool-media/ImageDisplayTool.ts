import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * ImageDisplayTool
 * AI 可调用的图片预览工具 — 同时预览多张图片，点击放大，支持引用
 *
 * 参数: images (string[]) — 图片路径或 URL 列表
 * 输出: { images: DisplayImage[] } — 前端渲染缩略图网格
 */
import { getLogger } from '@openliri/infra/monitoring';
import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolTag,
} from '@openliri/infra/utils/toolContract';
import { ImageUrlHelper } from './ImageUrlHelper';
import { statSync } from 'fs';
import path from 'path';
import {
  resolveAttachmentsDir,
  resolveImagesRoot,
  resolveMediaImagesRoot,
} from '@openliri/infra/environment';
import { resolveAccessibleMediaUrl, MediaRoot } from './MediaUrlResolver';

const logger = getLogger('tools:imageDisplay');

/** 与 image-handlers.ts 共用的安全图片根目录（单一事实源：core/mediaRoots） */

/** 图片可访问根映射（URL 前缀与 handleImageStatic 解析规则对应；调用时解析以跟随数据目录切换） */
function getImageMediaRoots(): MediaRoot[] {
  return [
    { root: resolveImagesRoot(), prefix: '/v1/images/static/' },
    {
      root: resolveAttachmentsDir(),
      prefix: '/v1/images/static/attachments/',
    },
  ];
}

export interface DisplayImage {
  /** 前端展示用的 URL */
  url: string;
  /** 图片名称（文件名） */
  name: string;
  /** 文件大小（字节），本地文件可用 */
  size?: number;
  /** 原始路径 */
  originalPath: string;
}

export interface ImageDisplayOutput {
  images: DisplayImage[];
  count: number;
}

/**
 * U-03（2026-10-19）：`image_display` 的**模型可见出参结构**（JSON Schema），
 * 与 `ImageDisplayOutput` 逐字段对齐（失败分支无 `data` 载荷）。
 */
const IMAGE_DISPLAY_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    images: {
      type: 'array',
      description: '可展示的图片列表',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '前端展示用的 URL' },
          name: { type: 'string', description: '图片名称（文件名）' },
          size: {
            type: 'number',
            description: '文件大小（字节，本地文件可用）',
          },
          originalPath: {
            type: 'string',
            description: '原始路径或 URL（入参回显）',
          },
        },
        required: ['url', 'name', 'originalPath'],
      },
    },
    count: { type: 'number', description: '有效图片数量' },
  },
  required: ['images', 'count'],
};

export class ImageDisplayTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.image_display;

  override tags = [ToolTag.READ];

  description =
    'Display/preview images directly in the chat conversation. MUST call this after generating images with image_generate to show results to the user. ' +
    'Users cannot open file paths themselves — images are only visible when you use this tool. ' +
    'Accepts local file paths or URLs. Supports thumbnail grid, click-to-enlarge, and citation.';

  /** U-03（2026-10-19）：模型可见出参结构（images/count） */
  override outputJsonSchema = IMAGE_DISPLAY_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'images',
      type: 'array',
      description:
        'Array of image file paths or URLs to display. ' +
        'e.g. ["/path/to/photo1.png", "https://example.com/image.jpg"]',
      required: true,
      items: {
        type: 'string',
        description: '图片文件路径或 URL',
      },
    },
  ];

  async execute(
    params: { images: string[] },
    _context: ToolUseContext
  ): Promise<ToolResult<ImageDisplayOutput>> {
    const { images } = params;

    if (!Array.isArray(images) || images.length === 0) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'images 参数必须是非空数组',
      };
    }

    const displayImages: DisplayImage[] = [];

    for (const input of images) {
      if (typeof input !== 'string' || !input.trim()) {
        continue;
      }

      const trimmed = input.trim();

      // URL 直接使用
      if (/^(?:https?:\/\/|data:|blob:|\/\/)/i.test(trimmed)) {
        // #2297：data: URI 不按 / 切分，避免名称变成 base64 载荷
        let name: string;
        if (/^data:/i.test(trimmed)) {
          const mime = trimmed.slice(5).split(/[;,]/)[0];
          const subtype = mime.includes('/') ? mime.split('/')[1] : '';
          name = `embedded.${subtype ? subtype.replace(/[^a-z0-9.+-]/gi, '') : 'image'}`;
        } else {
          const urlParts = trimmed.split('/');
          name = urlParts[urlParts.length - 1]?.split('?')[0] || 'image';
        }
        displayImages.push({
          url: trimmed,
          name,
          originalPath: trimmed,
        });
        continue;
      }

      // 本地文件路径
      const resolvedPath = path.resolve(trimmed);
      let fileStat: ReturnType<typeof statSync>;
      try {
        fileStat = statSync(resolvedPath);
      } catch {
        logger.warn('图片文件不存在或不可访问，跳过', { path: resolvedPath });
        continue;
      }
      // Issue #1174：仅接受常规文件且扩展名属于图片白名单，
      // 避免任意本地文件/目录被复制进可静态访问的 imported/ 目录。
      if (
        !fileStat.isFile() ||
        !ImageUrlHelper.looksLikeImagePath(resolvedPath)
      ) {
        logger.warn('不是受支持的图片文件，跳过', { path: resolvedPath });
        continue;
      }

      // 2026-08-12 修复：按文件实际位置生成可访问 URL（媒体库/输出/附件/复制到媒体库），
      // 不再一律拼 media/ 前缀（项目工作目录图片此前 404 → 前端占位符）
      const displayUrl = resolveAccessibleMediaUrl(resolvedPath, {
        mediaRoot: resolveMediaImagesRoot(),
        mediaPrefix: '/v1/images/static/media/',
        extraRoots: getImageMediaRoots(),
      });
      const name =
        ImageUrlHelper.extractFilename(resolvedPath) ||
        resolvedPath.split(/[\\/]/).pop() ||
        'image';

      displayImages.push({
        url: displayUrl,
        name,
        size: fileStat.size,
        originalPath: resolvedPath,
      });
    }

    if (displayImages.length === 0) {
      return {
        failureKind: 'not_found',
        success: false,
        error: '没有有效的图片可显示（文件不存在或路径无效）',
      };
    }

    logger.info(`显示 ${displayImages.length} 张图片`, {
      count: displayImages.length,
    });

    return {
      success: true,
      data: {
        images: displayImages,
        count: displayImages.length,
      },
    };
  }
}
