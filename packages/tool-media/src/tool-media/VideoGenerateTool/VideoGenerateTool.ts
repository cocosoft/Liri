import { TOOL_NAME_CONSTANTS, buildUserAgent } from '@openliri/infra/constants';
/**
 * VideoGenerateTool
 * AI 视频生成工具 — 模型管理驱动（照搬 ImageGenerateTool 模式）
 *
 * 支持双路径：
 *   - Router 模式（推荐）：resolveModelRoute → modelPricingService → providerRegistry
 *   - 兼容模式：params.provider 指定时直调 providerRegistry
 *
 * 异步支持（P0 简化版）：
 *   - 同步模式（默认）：等待生成完成
 *   - 异步模式（async: true）：立即返回 taskId，后台执行
 */

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
import { registerGeneratedMedia } from '@openliri/service/services/file/registerMediaFile';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import type { VideoGenerationResult } from '@openliri/infra/utils/aiContract';
import { VideoGenerationRouter } from './VideoGenerationRouter';
import { RegistryVideoProvider } from './providers/RegistryVideoProvider';
import { randomUUID } from 'crypto';
import { globalEventBus, SystemEvents } from '@openliri/kernel/events/EventBus';
import { getVideoTaskPersistence } from './VideoTaskPersistence';
import { getImageSafetyFilter } from '../ImageGenerateTool/ImageSafetyFilter';
// 2026-11-21（C5 媒体实现统一）：临时文件改走 infra TempMediaManager（不再手写 mkdir/write）
import { tempMediaManager } from '@openliri/infra/media/temp/TempMediaManager';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { checkSsrf } from '@openliri/tool-web';

const logger = getLogger('tools:videoGenerate');

/**
 * #2371：本机地址白名单（按 `URL.hostname` **精确**匹配）。
 *
 * 旧实现用 `imageUrl.includes('localhost')` / `includes('127.0.0.1')` 的子串判断区分
 * 「外网 https 交给 Provider」与「本机下载」，导致 `https://example.com/?localhost=1`
 * 这类 URL 被误判成本机而进入下载分支。
 */
const LOCAL_IMAGE_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
]);

/**
 * #2371：单次响应允许的最大字节数。
 *
 * 与 `ImageDownloader` 的上限**同源同默认值**（环境变量 `IMAGE_DOWNLOAD_MAX_SIZE_MB`，默认 50MB）；
 * 该常量未从 `ImageDownloader` 导出（#2338 刚改动该文件，本修复不动它），故按同一环境变量
 * 对齐口径，避免出现第二份互不相关的硬编码上限。
 */
const VIDEO_SOURCE_IMAGE_MAX_BYTES =
  (Number.parseInt(process.env.IMAGE_DOWNLOAD_MAX_SIZE_MB ?? '', 10) || 50) *
  1024 *
  1024;

/** #2371：手动跟随重定向的最大跳数（与 `ImageDownloader` 的 `MAX_REDIRECTS` 同口径） */
const VIDEO_SOURCE_MAX_REDIRECTS = 5;

/** #2371：需要手动跟随的重定向状态码 */
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** #2371：魔数检测结果 → 临时文件扩展名 */
const IMAGE_EXTENSION_BY_FORMAT: Record<string, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
  gif: '.gif',
  bmp: '.bmp',
};

export interface VideoGenerateParams {
  prompt: string;

  /** 可选 Provider 指定（兼容旧调用方式），未指定则从模型管理解析 */
  provider?: string;

  /** 可选覆盖模型，不传则从模型管理解析 */
  model?: string;

  /** 图生视频：本地图片路径 */
  imagePath?: string;

  /** 图生视频：远程图片 URL */
  imageUrl?: string;

  /** 反向提示词 */
  negativePrompt?: string;

  /** 视频时长（秒） */
  duration?: number;

  /** 宽高比，如 "16:9"、"9:16"、"1:1" */
  aspectRatio?: string;

  /** 分辨率，如 "720p"、"1080p" */
  resolution?: string;

  /** 随机种子 */
  seed?: number;

  /** 风格 */
  style?: string;

  /** 生成数量，默认 1 */
  n?: number;

  /** 是否异步模式（立即返回 taskId） */
  async?: boolean;
}

/**
 * U-03（2026-10-19）：`video_generate` 的**模型可见出参结构**（JSON Schema）。
 *
 * 两条出口：
 * - 异步提交：`{ taskId, status: 'pending' }`；
 * - 同步完成：`{ video|null, videos[], model, durationMs, cost{...} }`。
 * ⇒ 无两分支共有的根级字段，故不设 required。
 */
const VIDEO_GENERATE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: '异步任务 ID（async 模式）' },
    status: {
      type: 'string',
      enum: ['pending'],
      description: '任务状态（异步提交分支）',
    },
    video: {
      type: ['object', 'null'],
      description: '首个视频（完成分支；无产物时为 null）',
      properties: {
        url: { type: 'string', description: '可访问的视频地址' },
        prompt: { type: 'string', description: '视频描述' },
        duration: { type: 'number', description: '时长（秒）' },
        format: { type: 'string', description: '视频格式' },
      },
      required: ['url', 'prompt', 'duration', 'format'],
    },
    videos: {
      type: 'array',
      description: '生成的视频列表（完成分支）',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '可访问的视频地址' },
          width: { type: 'number', description: '宽度（像素）' },
          height: { type: 'number', description: '高度（像素）' },
          duration: { type: 'number', description: '时长（秒）' },
          format: { type: 'string', description: '视频格式' },
        },
        required: ['url', 'duration', 'format'],
      },
    },
    model: { type: 'string', description: '实际使用的模型名' },
    durationMs: { type: 'number', description: '生成耗时（毫秒）' },
    cost: {
      type: 'object',
      description: '费用明细（完成分支）',
      properties: {
        durationSeconds: { type: 'number', description: '计费时长（秒）' },
        estimatedCostUsd: { type: 'number', description: '估算成本（美元）' },
        billedBy: { type: 'string', description: '计费方式（按 duration）' },
        model: { type: 'string', description: '计费模型名' },
      },
      required: ['durationSeconds', 'estimatedCostUsd', 'billedBy', 'model'],
    },
  },
};

export class VideoGenerateTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.video_generate;

  description =
    'Generate videos using AI. Supports text-to-video and image-to-video via FAL.ai (Kling, Runway, MiniMax, etc.).';

  /** U-03（2026-10-19）：模型可见出参结构（异步提交 / 同步完成两分支） */
  override outputJsonSchema = VIDEO_GENERATE_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'prompt',
      type: 'string',
      description: 'Text description of the video to generate',
      required: true,
    },
    {
      name: 'provider',
      type: 'string',
      description:
        'AI provider to use (optional, auto-resolved from model management)',
      required: false,
    },
    {
      name: 'model',
      type: 'string',
      description: 'Model ID override (optional)',
      required: false,
    },
    {
      name: 'imagePath',
      type: 'string',
      description: 'Local image path for image-to-video generation',
      required: false,
    },
    {
      name: 'imageUrl',
      type: 'string',
      description: 'Remote image URL for image-to-video generation',
      required: false,
    },
    {
      name: 'negativePrompt',
      type: 'string',
      description: 'What to avoid in the generated video',
      required: false,
    },
    {
      name: 'duration',
      type: 'number',
      description: 'Video duration in seconds',
      required: false,
    },
    {
      name: 'aspectRatio',
      type: 'string',
      description: 'Aspect ratio (e.g. "16:9", "9:16", "1:1")',
      required: false,
    },
    {
      name: 'resolution',
      type: 'string',
      description: 'Video resolution (e.g. "720p", "1080p")',
      required: false,
    },
    {
      name: 'seed',
      type: 'number',
      description: 'Random seed for reproducible generation',
      required: false,
    },
    {
      name: 'style',
      type: 'string',
      description: 'Video style (e.g., cinematic, anime, realistic)',
      required: false,
    },
    {
      name: 'async',
      type: 'boolean',
      description:
        'Run asynchronously in background (returns taskId immediately)',
      required: false,
      default: false,
    },
  ];

  // ⚠️ 2026-09-29 修正：**移除** `video` —— 它是**另一个真实工具**的名字
  // （`tools/VideoTool/VideoTool.ts` 的 `name = 'video'`，且在 `/v1/tools` 内）
  // ⇒ 真实工具名不得作为他工具的别名（同族先例：`TodoWriteTool` 的 `create_task_list`）。
  override aliases = ['generate-video'];
  override searchHint = 'Generate videos using AI providers';

  // ----- Router 缓存（5 分钟 TTL）-----

  private static router: VideoGenerationRouter | null = null;
  private static routerCreatedAt: number = 0;
  private static readonly ROUTER_TTL = 5 * 60 * 1000;

  /** 缓存解析到的模型名（用于 Router 模式透传） */
  private static resolvedModelName: string = '';

  // ----- 异步任务持久化 -----

  private static getPersistence(): ReturnType<typeof getVideoTaskPersistence> {
    return getVideoTaskPersistence();
  }

  // ----- 任务取消（P2，2026-08-26）-----

  /** 已取消任务集合（内存标记；取消后即使生成返回也丢弃结果） */
  private static cancelledTasks = new Set<string>();

  /** 取消任务：标记 cancelled 状态 + 后续结果丢弃（不再标记 completed） */
  static cancelTask(taskId: string): void {
    VideoGenerateTool.cancelledTasks.add(taskId);
    try {
      VideoGenerateTool.getPersistence().update(taskId, {
        status: 'cancelled',
        error: '用户取消',
        completedAt: Date.now(),
      });
    } catch {
      // 任务记录不存在时忽略
    }
    globalEventBus.publish(SystemEvents.TASK_FAILED, {
      taskId,
      taskType: 'video_generation',
      error: '用户取消',
    });
    logger.info('VideoGenerateTool 任务已取消', { taskId });
  }

  /** 任务是否已被取消 */
  static isCancelled(taskId: string): boolean {
    return VideoGenerateTool.cancelledTasks.has(taskId);
  }

  // ================================================================
  //  入口
  // ================================================================

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const params = input as unknown as VideoGenerateParams;
    // Issue #1353：图生视频允许省略 prompt；统一归一化为字符串，避免安全过滤 toLowerCase 崩溃
    const promptText = typeof params.prompt === 'string' ? params.prompt : '';

    // 图生视频：有图片时 prompt 可选；文生视频：必须输入 prompt
    const hasImage = !!(params.imagePath || params.imageUrl);
    if (!hasImage && (!promptText || typeof params.prompt !== 'string')) {
      return {
        failureKind: 'tool_error',
        success: false,
        error:
          'prompt is required and must be a string (optional when image is provided)',
      };
    }
    const normalizedParams: VideoGenerateParams = {
      ...params,
      prompt: promptText,
    };

    // 内容安全审核（复用 ImageSafetyFilter 的 prompt 关键词检测）
    const safetyCheck = getImageSafetyFilter().beforeGenerate(promptText);
    if (!safetyCheck.passed) {
      return {
        failureKind: 'safety_blocked',
        success: false,
        error: `内容安全审核未通过: ${safetyCheck.reason}`,
      };
    }

    try {
      // 异步模式：立即返回 taskId，后台执行
      if (normalizedParams.async === true) {
        return this.executeAsync(normalizedParams);
      }

      // 同步模式：等待生成完成
      const result = await this.runVideoGeneration(normalizedParams);
      return this.buildToolResult(result);
    } catch (error) {
      await handleError(error, {
        module: 'tools:videoGenerate',
        action: 'execute',
      });
      return {
        failureKind: 'tool_error',
        success: false,
        error: `视频生成失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // ================================================================
  //  异步模式
  // ================================================================

  /** 异步模式：立即返回 taskId，后台执行，结果持久化到 video_tasks 表 */
  private executeAsync(params: VideoGenerateParams): ToolResult {
    const taskId = randomUUID();
    const persistence = VideoGenerateTool.getPersistence();
    const startedAt = Date.now();

    // 判断生成模式
    const isImageToVideo = !!(params.imageUrl || params.imagePath);
    const mode: 'text-to-video' | 'image-to-video' = isImageToVideo
      ? 'image-to-video'
      : 'text-to-video';

    // 大模型预估耗时（Wan2.2-I2V-A14B 约 20 分钟，T2V 约 10 分钟）
    const estimatedMs = isImageToVideo ? 20 * 60 * 1000 : 10 * 60 * 1000;

    // 持久化任务记录（重启后不丢失）
    persistence.create({
      id: taskId,
      status: 'pending',
      mode,
      prompt: params.prompt,
      model: params.model,
      sourceImageUrl: params.imageUrl || params.imagePath || undefined,
      progress: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // 定时更新进度：基于已用时间 + 对数曲线模拟（上限 90%，完成时跳到 100%）
    const progressInterval = setInterval(() => {
      // P2 取消：停止进度更新（任务已标记 cancelled）
      if (VideoGenerateTool.isCancelled(taskId)) {
        clearInterval(progressInterval);
        return;
      }
      const elapsed = Date.now() - startedAt;
      // 对数曲线：前期快、后期慢，更接近真实生成感知
      const raw = Math.log(1 + (elapsed / estimatedMs) * 9) / Math.log(10);
      const progress = Math.min(Math.round(raw * 90), 90);
      persistence.update(taskId, { progress });
      logger.debug('视频生成进度更新', { taskId, progress });
    }, 5000);
    // 不阻塞进程退出（进度模拟定时器，任务结束即清理）
    progressInterval.unref?.();

    // 确保 interval 不会无限运行（安全上限）
    const maxTimer = setTimeout(() => {
      clearInterval(progressInterval);
    }, estimatedMs * 2);

    this.runVideoGeneration(params)
      .then(async (result) => {
        clearInterval(progressInterval);
        clearTimeout(maxTimer);

        // P2 取消：任务已取消 → 丢弃结果，不标记 completed
        if (VideoGenerateTool.isCancelled(taskId)) {
          logger.info('VideoGenerateTool 任务已取消，结果丢弃', { taskId });
          return;
        }

        if (result.success) {
          // 先跳到 95% 让用户感知即将完成
          persistence.update(taskId, { progress: 95 });
          const toolResult = await this.buildToolResult(result);
          const videoData = toolResult.data as any;
          const resultVideoUrl =
            videoData?.video?.url || videoData?.videos?.[0]?.url || undefined;

          // 检测下载是否成功：本地 URL 以 /v1/videos/static/ 开头
          const isLocalUrl =
            resultVideoUrl && resultVideoUrl.startsWith('/v1/videos/static/');

          if (!isLocalUrl && resultVideoUrl) {
            logger.error(
              'VideoGenerateTool . 视频生成成功但下载到本地失败（URL非本地）',
              { taskId, resultVideoUrl: resultVideoUrl.slice(0, 120) }
            );
          }

          // P2-10 修复：原实现 `isLocalUrl || !resultVideoUrl ? 'completed' : 'completed'`
          // 两个分支都是 completed，下载失败也被标记成功（前端误判 + 掩盖故障）。
          // 改为：生成成功且落盘本地 → completed；否则 → failed（走失败通知）。
          if (!isLocalUrl) {
            persistence.update(taskId, {
              status: 'failed',
              progress: 0,
              error: resultVideoUrl
                ? '视频生成成功但下载到本地失败'
                : '视频生成未返回本地文件',
              resultVideoUrl,
              completedAt: Date.now(),
            });
            globalEventBus.publish(SystemEvents.TASK_FAILED, {
              taskId,
              taskType: 'video_generation',
              error: resultVideoUrl
                ? '视频生成成功但下载到本地失败'
                : '视频生成未返回本地文件',
            });
            return;
          }

          persistence.update(taskId, {
            status: 'completed',
            progress: 100,
            resultJson: JSON.stringify(result.data),
            resultVideoUrl,
            completedAt: Date.now(),
          });
          globalEventBus.publish(SystemEvents.TASK_COMPLETED, {
            taskId,
            taskType: 'video_generation',
            result: {
              model: result.model,
              videos: result.data,
              durationMs: result.durationMs,
              resultVideoUrl,
            },
          });
        } else {
          logger.error('VideoGenerateTool 异步任务失败', {
            taskId,
            mode,
            error: result.error,
            prompt: params.prompt?.slice(0, 80),
          });
          await handleError(
            new AppError(
              result.error || '未知错误',
              ErrorCategory.API,
              ErrorSeverity.HIGH,
              'VIDEO_GEN_FAILED'
            ),
            { module: 'tools:videoGenerate', action: 'executeAsync' }
          );
          persistence.update(taskId, {
            status: 'failed',
            progress: 0,
            error: result.error,
            completedAt: Date.now(),
          });
          globalEventBus.publish(SystemEvents.TASK_FAILED, {
            taskId,
            taskType: 'video_generation',
            error: result.error,
          });
        }
      })
      .catch(async (error) => {
        clearInterval(progressInterval);
        clearTimeout(maxTimer);

        // P2 取消：取消导致的异常不重复标记失败
        if (VideoGenerateTool.isCancelled(taskId)) return;

        const errorMsg = error instanceof Error ? error.message : String(error);
        await handleError(error, {
          module: 'tools:videoGenerate',
          action: 'executeAsync',
        });
        persistence.update(taskId, {
          status: 'failed',
          progress: 0,
          error: errorMsg,
          completedAt: Date.now(),
        });
        globalEventBus.publish(SystemEvents.TASK_FAILED, {
          taskId,
          taskType: 'video_generation',
          error: errorMsg,
        });
      });

    logger.info('VideoGenerateTool 异步任务已提交', { taskId, mode });
    return {
      success: true,
      data: { taskId, status: 'pending' },
      output: `视频生成任务已提交 (taskId: ${taskId})，生成完成后将自动保存。`,
    };
  }

  // ================================================================
  //  统一生成入口
  // ================================================================

  /** 统一生成入口（同步/异步共享） */
  private async runVideoGeneration(
    params: VideoGenerateParams
  ): Promise<VideoGenerationResult> {
    // 归一化：imagePath → imageUrl（Provider 层只认 imageUrl）
    const resolvedParams = { ...params };

    if (resolvedParams.imagePath && !resolvedParams.imageUrl) {
      // 如果是远程 URL（http/https），直接作为 imageUrl
      if (
        resolvedParams.imagePath.startsWith('http://') ||
        resolvedParams.imagePath.startsWith('https://')
      ) {
        resolvedParams.imageUrl = resolvedParams.imagePath;
      }
      // 本地路径后续可扩展为 upload → URL 流程
    }

    // 图生视频：将本地/内网 imageUrl 下载到临时文件（供 Provider 上传用）
    // 注意：同时保留 imageUrl 和 imagePath，各 Provider 按能力选用
    if (resolvedParams.imageUrl && !resolvedParams.imagePath) {
      const localFile = await this.normalizeImageUrlToPath(
        resolvedParams.imageUrl
      );
      if (localFile) {
        resolvedParams.imagePath = localFile;
        // 不清空 imageUrl！保留原始 URL 供能够直接访问的 Provider 使用
        logger.info('VideoGenerateTool . imageUrl 转本地临时文件', {
          imagePath: localFile,
          imageUrl: resolvedParams.imageUrl?.slice(0, 80),
        });
      }
    }

    // 兼容模式：指定 provider 时直调 providerRegistry
    if (resolvedParams.provider) {
      logger.info('VideoGenerateTool . 走兼容模式', {
        provider: resolvedParams.provider,
      });
      const provider = getAiRuntimePort().providerRegistry.get(
        resolvedParams.provider
      );
      if (!provider.generateVideo) {
        // @tool-failure-exempt VideoGenerationResult 是中间结果；ToolResult 信封在 execute 组装
        return {
          success: false,
          data: [],
          error: `Provider "${resolvedParams.provider}" 不支持视频生成`,
          durationMs: 0,
        };
      }
      const model =
        resolvedParams.model ||
        (await getAiRuntimePort().resolveModelRoute(RouteKey.VIDEO_GENERATE)) ||
        '';
      return provider.generateVideo({ ...resolvedParams, model });
    }

    // Router 模式：从模型管理解析 Provider（推荐路径）
    logger.info('VideoGenerateTool . 走 Router 模式', {
      mode:
        resolvedParams.imageUrl || resolvedParams.imagePath
          ? 'image-to-video'
          : 'text-to-video',
      prompt: resolvedParams.prompt?.slice(0, 60),
    });
    try {
      // 按生成模式选择任务分工：文生视频 / 图生视频
      const isImageToVideo = !!(
        resolvedParams.imageUrl || resolvedParams.imagePath
      );

      // 每次都重新解析模型名（不依赖静态缓存 resolvedModelName）
      let model = resolvedParams.model || '';
      if (!model) {
        const routeKey = isImageToVideo
          ? RouteKey.IMAGE_TO_VIDEO
          : RouteKey.TEXT_TO_VIDEO;

        // 图生视频回退链：IMAGE_TO_VIDEO → TEXT_TO_VIDEO → VIDEO_GENERATE
        // resolveModelRoute() 对未配置任务类型会回退到 default（对话模型）
        // 因此每一步都必须校验视频能力，不通过则继续尝试下一个 fallback
        model = await getAiRuntimePort().resolveModelRoute(routeKey);

        if (model && !(await this.checkModelVideoCapability(model))) {
          logger.warning('VideoGenerateTool . 路由解析到非视频模型，继续回退', {
            model,
            routeKey,
            mode: isImageToVideo ? 'image-to-video' : 'text-to-video',
          });
          model = '';
        }

        if (!model && isImageToVideo) {
          model = await getAiRuntimePort().resolveModelRoute(
            RouteKey.TEXT_TO_VIDEO
          );

          if (model && !(await this.checkModelVideoCapability(model))) {
            logger.warning(
              'VideoGenerateTool . TEXT_TO_VIDEO 回退解析到非视频模型，继续回退',
              { model }
            );
            model = '';
          }
        }

        if (!model) {
          model = await getAiRuntimePort().resolveModelRoute(
            RouteKey.VIDEO_GENERATE
          );

          if (model && !(await this.checkModelVideoCapability(model))) {
            logger.warning(
              'VideoGenerateTool . VIDEO_GENERATE 回退解析到非视频模型',
              { model }
            );
            model = '';
          }
        }

        logger.info('VideoGenerateTool . 路由解析模型（任务分工）', {
          mode: isImageToVideo ? 'image-to-video' : 'text-to-video',
          routeKey,
          resolved: model || '(空)',
        });
      }

      const router = await this.getRouter(model);

      if (!model) {
        logger.error('VideoGenerateTool . 未解析到生视频模型');
        // @tool-failure-exempt VideoGenerationResult 是中间结果；ToolResult 信封在 execute 组装
        return {
          success: false,
          data: [],
          error:
            '未配置生视频模型。请在 模型管理 → 任务分工 中为"生视频"任务指定一个支持视频生成的模型。',
          durationMs: 0,
        };
      }

      logger.info('VideoGenerateTool . Router 已就绪', {
        model,
        providers: router.getProviders().map((p) => p.type),
      });

      const result = await router.generate({ ...resolvedParams, model });

      if (!result.success) {
        logger.error('VideoGenerateTool . Router 生成失败', {
          model,
          error: result.error,
          providerCount: router.getProviders().length,
        });
        await handleError(
          new AppError(
            result.error || '所有 Provider 均失败',
            ErrorCategory.API,
            ErrorSeverity.HIGH,
            'VIDEO_ROUTER_ALL_FAILED'
          ),
          { module: 'tools:videoGenerate', action: 'generate' }
        );
      }

      return result;
    } catch (e) {
      await handleError(e, {
        module: 'tools:videoGenerate',
        action: 'generate',
      });
      // @tool-failure-exempt VideoGenerationResult 是中间结果；ToolResult 信封在 execute 组装
      return {
        success: false,
        data: [],
        error: `视频生成路由异常: ${e instanceof Error ? e.message : String(e)}`,
        durationMs: 0,
      };
    }
  }

  // ================================================================
  //  Router 创建（照搬 ImageGenerateTool.getRouter()）
  // ================================================================

  /**
   * 检查模型是否具备视频生成能力
   *
   * 通过 DB model_registry.capabilities 字段校验，
   * 防止 modelRouter.resolve() 回退链将对话模型泄漏到视频 API。
   */
  private async checkModelVideoCapability(modelId: string): Promise<boolean> {
    try {
      const modelRecord = await getAiModelCatalogPort().getModelRecord(modelId);
      if (!modelRecord) return false;
      const caps = modelRecord.capabilities || [];
      return caps.some((c) =>
        ['video_generation', 'text_to_video', 'image_to_video'].includes(c)
      );
    } catch (err) {
      return false;
    }
  }

  // ================================================================
  //  Router 创建（照搬 ImageGenerateTool.getRouter()）
  // ================================================================

  /**
   * 将 imageUrl（本机图片服务）下载到本地临时文件
   *
   * 外部 Provider 无法访问本地 URL，需要先下载到文件，再由 Provider 上传。
   * 外网 URL 直接返回 null（交给 Provider 用自己的 URL）。
   */
  private async normalizeImageUrlToPath(
    imageUrl: string
  ): Promise<string | null> {
    let parsed: URL;
    try {
      parsed = new URL(imageUrl);
    } catch {
      logger.warn('VideoGenerateTool . imageUrl 不是合法 URL', {
        url: imageUrl.slice(0, 120),
      });
      return null;
    }

    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      logger.warn('VideoGenerateTool . imageUrl 协议不被支持', {
        url: imageUrl.slice(0, 120),
        protocol,
      });
      return null;
    }

    // #2371：按 hostname 精确判定本机（禁止子串判断，见 LOCAL_IMAGE_HOSTNAMES）
    if (!LOCAL_IMAGE_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      logger.info('VideoGenerateTool . 外部 imageUrl 交给 Provider 直接使用', {
        url: imageUrl.slice(0, 120),
        hostname: parsed.hostname,
      });
      return null; // 外部可访问，Provider 可直接用
    }

    logger.info('VideoGenerateTool . 下载本机 imageUrl', {
      url: imageUrl.slice(0, 120),
    });

    try {
      return await this.downloadLocalImageToTemp(parsed);
    } catch (e) {
      logger.warn('VideoGenerateTool . imageUrl 下载异常', {
        error: String(e),
        url: imageUrl.slice(0, 120),
      });
      await handleError(e, {
        module: 'tools:videoGenerate',
        action: 'normalizeImageUrlToPath',
      });
      return null;
    }
  }

  /**
   * #2371：下载本机图片到临时文件（逐跳安全校验）。
   *
   * 首跳的 host 已由 `normalizeImageUrlToPath` 按白名单确认为**本机地址**（产品语义：本机图片
   * 服务需要先落盘再交给 Provider），故首跳不套 `checkSsrf`（该判据把回环/内网一律判 blocked）。
   * 从第二跳起，重定向目标是服务端可控的、不再受调用方意图约束 ⇒ **每一跳发请求前**先
   * `checkSsrf`，被拦即失败且不发出请求。
   *
   * 协议 / 重定向 / 大小 / content-type / 图片魔数全部校验通过**之后**才落盘 ⇒
   * 失败路径不会留下已写的临时文件。
   */
  private async downloadLocalImageToTemp(startUrl: URL): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      let currentUrl = startUrl;

      for (let hop = 0; ; hop += 1) {
        if (hop > 0) {
          const ssrf = await checkSsrf(currentUrl.toString());
          if (ssrf.blocked) {
            throw new Error(
              `重定向目标被 SSRF 拦截：${ssrf.reason ?? 'blocked'}`
            );
          }
        }

        const response = await fetch(currentUrl.toString(), {
          signal: controller.signal,
          redirect: 'manual', // 禁止自动 follow：每一跳都要先过 checkSsrf
          headers: {
            Accept: 'image/*',
            'User-Agent': buildUserAgent('VideoGenerateTool'),
          },
        });

        if (REDIRECT_STATUS_CODES.has(response.status)) {
          if (hop >= VIDEO_SOURCE_MAX_REDIRECTS) {
            throw new Error(
              `重定向次数过多（超过 ${VIDEO_SOURCE_MAX_REDIRECTS} 跳）`
            );
          }
          const location = response.headers.get('location');
          if (!location) {
            throw new Error('重定向响应缺少 Location');
          }
          // Location 允许相对路径 ⇒ 以当前 URL 为基准解析
          const nextUrl = new URL(location, currentUrl);
          if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
            throw new Error(`重定向目标协议不被允许：${nextUrl.protocol}`);
          }
          currentUrl = nextUrl;
          continue;
        }

        if (!response.ok) {
          throw new Error(
            `HTTP ${response.status}：${currentUrl.toString().slice(0, 120)}`
          );
        }

        const contentType = (response.headers.get('content-type') ?? '')
          .split(';')[0]!
          .trim()
          .toLowerCase();
        if (!contentType.startsWith('image/')) {
          throw new Error(
            `响应 content-type 不是图片：${contentType || '(缺失)'}`
          );
        }

        const declaredLength = Number.parseInt(
          response.headers.get('content-length') ?? '',
          10
        );
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > VIDEO_SOURCE_IMAGE_MAX_BYTES
        ) {
          throw new Error(
            `图片过大（声明 ${declaredLength} 字节），上限 ${VIDEO_SOURCE_IMAGE_MAX_BYTES} 字节`
          );
        }

        const buffer = await this.readImageBodyWithLimit(response);

        // 图片魔数校验（不信任 content-type / 扩展名）
        const format = imageFormatDetector.detectFormat(buffer);
        if (!format) {
          throw new Error('下载内容不是有效的图片格式（魔数校验失败）');
        }

        const tempPath = tempMediaManager.writeFile(
          'video-src',
          IMAGE_EXTENSION_BY_FORMAT[format.format] ?? '.img',
          buffer
        );
        if (!tempPath) {
          throw new Error('临时文件写入失败');
        }
        return tempPath;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * #2371：读取响应体，超过 `VIDEO_SOURCE_IMAGE_MAX_BYTES` 立即中止（不把超限内容读进内存）。
   */
  private async readImageBodyWithLimit(response: Response): Promise<Buffer> {
    const limit = VIDEO_SOURCE_IMAGE_MAX_BYTES;

    if (!response.body) {
      const fallback = Buffer.from(await response.arrayBuffer());
      if (fallback.length > limit) {
        throw new Error(
          `图片过大（超过 ${Math.floor(limit / 1024 / 1024)}MB）`
        );
      }
      return fallback;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        // 主动断开下载流；取消失败不影响「超限拒绝」的结论
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `图片过大（超过 ${Math.floor(limit / 1024 / 1024)}MB），下载已中止`
        );
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  // ================================================================
  //  Router 创建（照搬 ImageGenerateTool.getRouter()）
  // ================================================================

  /** 获取 Router 实例（模型驱动 + TTL 刷新）
   *
   * @param model — 可选：显式传入要使用的模型名，跳过 modelRouter 解析
   */
  private async getRouter(model?: string): Promise<VideoGenerationRouter> {
    // TTL 过期时自动重建
    if (
      VideoGenerateTool.router &&
      Date.now() - VideoGenerateTool.routerCreatedAt >
        VideoGenerateTool.ROUTER_TTL
    ) {
      logger.info('VideoGenerateTool.getRouter() . Router TTL 过期，重建');
      VideoGenerateTool.router = null;
    }

    // 空 Provider 时重建
    if (
      VideoGenerateTool.router &&
      VideoGenerateTool.router.getProviders().length === 0
    ) {
      VideoGenerateTool.router = null;
    }

    if (!VideoGenerateTool.router) {
      logger.info('VideoGenerateTool.getRouter() . 创建 Router（模型驱动）');
      VideoGenerateTool.router = new VideoGenerationRouter();
      VideoGenerateTool.routerCreatedAt = Date.now();

      try {
        // 1. 解析模型名：优先使用显式传入的模型，否则从任务分工解析（兼容旧路径）
        let resolvedModel = model || '';
        if (!resolvedModel) {
          resolvedModel = await getAiRuntimePort().resolveModelRoute(
            RouteKey.VIDEO_GENERATE
          );
        }

        if (!resolvedModel) {
          throw new AppError(
            '未配置生视频模型，请在模型管理 → 任务分工中设置生视频模型',
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'NO_VIDEO_MODEL_CONFIGURED'
          );
        }

        // 2. 从 DB 匹配模型记录
        // model 可能是 UUID 或 modelId，需要同时按 id 和 modelId 匹配
        const modelRecord =
          await getAiModelCatalogPort().getModelRecord(resolvedModel);
        if (!modelRecord) {
          throw new AppError(
            `模型 "${resolvedModel}" 未在 DB 中注册`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'MODEL_NOT_FOUND'
          );
        }

        // 3. 验证模型能力：防止回退链将对话模型泄漏到视频 API
        const caps = modelRecord.capabilities || [];
        if (
          !caps.some((c) =>
            ['video_generation', 'text_to_video', 'image_to_video'].includes(c)
          )
        ) {
          throw new AppError(
            `模型 "${resolvedModel}" 不具备视频生成能力（当前 capabilities: [${caps.join(', ')}]）。请在模型管理中将该模型的 capabilities 添加 video_generation / text_to_video / image_to_video，或在任务分工中指定支持视频的模型。`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'MODEL_NOT_VIDEO_CAPABLE'
          );
        }

        // 4. 通过 ProviderSyncService 解析 registry ID
        const providerRegistryId =
          getAiModelCatalogPort().resolveProviderRegistryId(
            modelRecord.providerId
          ) || modelRecord.providerId;

        // 5. 从 ProviderRegistry 获取 AIProvider 实例
        let aiProvider: AIProvider;
        try {
          aiProvider =
            getAiRuntimePort().providerRegistry.get(providerRegistryId);
        } catch (err) {
          throw new AppError(
            `Provider "${modelRecord.providerId}" 未注册`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_NOT_FOUND'
          );
        }

        // 6. 鸭子类型检查
        if (!aiProvider.generateVideo) {
          throw new AppError(
            `Provider "${aiProvider.displayName}" 不支持视频生成`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_NO_VIDEO_SUPPORT'
          );
        }

        // 7. 归一化 Provider 类型
        const realType =
          getAiRuntimePort().providerRegistry.getProviderTypeById?.(
            aiProvider.id
          );
        const normalized = (realType ?? '').toLowerCase();
        let mappedType: 'fal' | 'openai' | null = null;
        if (normalized === 'fal') mappedType = 'fal';
        else if (
          normalized === 'openai' ||
          normalized === 'custom' ||
          normalized === 'siliconflow'
        )
          mappedType = 'openai';

        if (!mappedType) {
          throw new AppError(
            `无法确定 Provider "${aiProvider.displayName}" 的类型`,
            ErrorCategory.CONFIGURATION,
            ErrorSeverity.HIGH,
            'PROVIDER_TYPE_UNKNOWN'
          );
        }

        VideoGenerateTool.router.setProviders([
          new RegistryVideoProvider(aiProvider, mappedType),
        ]);
        VideoGenerateTool.resolvedModelName = modelRecord.modelId;
        logger.info('VideoGenerateTool.getRouter() . 模型匹配完成', {
          modelId: modelRecord.modelId,
          provider: aiProvider.displayName,
          mappedType,
        });
      } catch (error) {
        await handleError(error, {
          module: 'tools:videoGenerate',
          action: '创建Router失败',
        });
        throw error;
      }
    }
    return VideoGenerateTool.router;
  }

  // ================================================================
  //  结果转换
  // ================================================================

  /** 将 VideoGenerationResult 转为 ToolResult + 注册到 FileRegistry */
  private async buildToolResult(
    result: VideoGenerationResult
  ): Promise<ToolResult> {
    if (!result.success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: result.error || '视频生成失败',
      };
    }

    const videos = result.data || [];

    // 同步下载视频到本地并注册到 FileRegistry（对照 ImageGenerateTool）
    // 优先使用 Provider 层已下载的 Buffer（带鉴权），避免 FileRegistry 单独 fetch
    const persistedVideos = await Promise.all(
      videos.map(async (video) => {
        if (!video.url) return video;
        const ext = video.format || 'mp4';
        try {
          const regResult = await registerGeneratedMedia(
            video.url,
            `AI 生成视频`,
            'video',
            ext,
            result.videoBuffer
          );
          if (regResult?.savedPath) {
            return {
              ...video,
              localUrl: `/v1/videos/static/${regResult.savedPath}`,
              filePath: regResult.savedFullPath,
            };
          }
        } catch (e) {
          logger.warn('VideoGenerateTool . registerMediaFile 失败', {
            url: video.url,
            error: String(e),
          });
        }
        return video;
      })
    );

    const firstVideo = persistedVideos[0];
    const localUrl = (firstVideo as any)?.localUrl || firstVideo?.url;

    return {
      success: true,
      data: {
        video: firstVideo
          ? {
              url: localUrl,
              prompt: `AI 生成视频`,
              duration: firstVideo.duration ?? 0,
              format: firstVideo.format || 'mp4',
            }
          : null,
        videos: persistedVideos.map((v) => ({
          url: (v as any).localUrl || v.url,
          width: v.width,
          height: v.height,
          duration: v.duration,
          format: v.format,
        })),
        model: result.model,
        durationMs: result.durationMs,
        cost: {
          durationSeconds: (result.durationMs || 0) / 1000,
          estimatedCostUsd: ((result.durationMs || 0) / 1000) * 0.001,
          billedBy: 'duration',
          model: result.model,
        },
      },
      output: `视频生成完成: ${persistedVideos.length} 个视频，耗时 ${(result.durationMs / 1000).toFixed(1)}s，模型 ${result.model || 'unknown'}`,
    };
  }
}

export function createVideoGenerateTool(): VideoGenerateTool {
  return new VideoGenerateTool();
}
