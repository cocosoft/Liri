// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OpenAIProvider 媒体能力伴随模块（图像生成 / 视觉分析 / 视频生成）。
 *
 * 从 OpenAIProvider.ts 按职责拆分（架构健康度 oversized 治理）；
 * 行为、日志与错误处理保持原样，宿主状态经 OpenAIProviderMediaHost 显式注入。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
  VideoGenerationParams,
  VideoGenerationResult,
  VisionAnalysisParams,
  VisionAnalysisResult,
} from './AIProvider';

const logger = getLogger('ai:openai');

/** 媒体方法所需的宿主状态（由 OpenAIProvider 提供，避免反向 import 造成循环依赖） */
export interface OpenAIProviderMediaHost {
  id: string;
  apiKey: string;
  baseUrl: string;
  defaultModel?: string;
  /** 基类受保护静态方法 `fetchWithConnectionRetry` 的宿主注入包装 */
  fetchWithConnectionRetry: (
    url: string,
    init?: RequestInit,
    maxRetries?: number
  ) => Promise<Response>;
}

/**
 * OpenAI DALL-E 3 图像生成
 * 走 /v1/images/generations 端点
 */
export async function generateImageMedia(
  host: OpenAIProviderMediaHost,
  params: import('./AIProvider').ImageGenerationParams
): Promise<import('./AIProvider').ImageGenerationResult> {
  const startTime = Date.now();
  // 模型来源：调用方传入 > modelRouter 配置 > 报错
  let model = params.model || host.defaultModel;

  // P3-2: 透明背景自动路由 — gpt-image-2 不支持透明背景，自动切换为 gpt-image-1.5
  if (
    params.format === 'png' &&
    params.quality === 'standard' &&
    model === 'gpt-image-2' &&
    (params as unknown as Record<string, unknown>).background ===
      'transparent'
  ) {
    logger.info('OpenAIProvider.generateImage() · 透明背景自动路由', {
      from: model,
      to: 'gpt-image-1.5',
    });
    model = 'gpt-image-1.5';
  }

  if (!model) {
    logger.warn('OpenAIProvider.generateImage() · 未配置生图模型', {
      providerId: host.id,
      hasDefaultModel: !!host.defaultModel,
    });
    return {
      success: false,
      data: [],
      error:
        'No image generation model configured. Please set a model in model management.',
      durationMs: 0,
    };
  }

  logger.info('OpenAIProvider.generateImage()', {
    providerId: host.id,
    model,
    baseUrl: host.baseUrl,
    prompt: params.prompt.slice(0, 50),
    size: params.size,
  });

  const body: Record<string, unknown> = {
    model,
    prompt: params.prompt,
    n: params.n ?? 1,
    size: params.size ?? '1024x1024',
  };

  // DALL-E 专有参数（仅当模型名匹配 dall-e 时附加）
  if (model.toLowerCase().startsWith('dall-e')) {
    body.quality = params.quality ?? 'standard';
    body.style = params.style ?? 'vivid';
    body.response_format = 'b64_json';
    if (body.quality === 'hd' && body.size === '1024x1024') {
      body.size = '1792x1024';
    }
  }

  try {
    // 使用 fetchWithConnectionRetry（基类已注入系统 CA 证书 dispatcher，解决 Windows SSL 证书问题）
    const response = await host.fetchWithConnectionRetry(
      `${host.baseUrl}/images/generations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${host.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      },
      0 // 图片生成不自动重试（避免重复请求和重复计费）
    );

    if (!response.ok) {
      const errorBody = await response.text();
      return {
        success: false,
        data: [],
        error: `Image generation API error (${response.status}): ${errorBody}`,
        durationMs: Date.now() - startTime,
      };
    }

    const data = (await response.json()) as Record<string, unknown>;
    const images = (data.data as Array<Record<string, string>>) || [];

    return {
      success: true,
      data: images.map((img: Record<string, string>) => ({
        url: img.url || `data:image/png;base64,${img.b64_json}`,
        b64_json: img.b64_json,
        alt: params.prompt,
      })),
      model: model,
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);

    // 检测 SSL/TLS 证书错误，提供用户友好的解决建议
    const isSSLError = /certificate|ssl|tls|unable to verify/i.test(
      errorMessage
    );

    const userHint = isSSLError
      ? `SSL 证书验证失败。请尝试以下操作：\n` +
        `1. 设置环境变量 NODE_EXTRA_CA_CERTS 指向系统 CA 证书文件\n` +
        `   （如 Git\\mingw64\\ssl\\cert.pem 或 curl\\ca-bundle.crt）\n` +
        `2. 如在代理环境下使用，请确认代理证书已加入信任列表\n` +
        `原始错误: ${errorMessage}`
      : `Image generation failed: ${errorMessage}`;

    logger.warn('OpenAIProvider.generateImage() · 请求失败', {
      providerId: host.id,
      model,
      isSSLError,
      error: errorMessage,
    });

    return {
      success: false,
      data: [],
      error: userHint,
      durationMs: Date.now() - startTime,
    };
  }
}

/**
 * OpenAI Vision 图片分析
 * 直接构造 chat/completions 多模态请求
 *
 * 默认 max_tokens 与 AnthropicProvider / chat 对齐为 4096：含思考模式（`reasoning_content`）
 * 的模型会先消耗思考 tokens，1024 会被思考耗尽导致正文为空（`finish_reason=length`，
 * 真机 2026-12-19 实证：`deepseek-v4-flash` 读文档页时 reasoning 用满 1024、content 为空）。
 */
export async function analyzeImageMedia(
  host: OpenAIProviderMediaHost,
  params: import('./AIProvider').VisionAnalysisParams
): Promise<import('./AIProvider').VisionAnalysisResult> {
  const startTime = Date.now();
  const base64 = params.imageBuffer.toString('base64');
  const dataUrl = `data:${params.mimeType};base64,${base64}`;
  const maxTokens = params.maxTokens ?? 4096;

  const requestBody = {
    model: params.model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: params.prompt || '请详细描述这张图片的内容。',
          },
          {
            type: 'image_url',
            image_url: {
              url: dataUrl,
              detail: params.detail || 'auto',
            },
          },
        ],
      },
    ],
    max_tokens: maxTokens,
  };

  try {
    const response = await fetch(`${host.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${host.apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(120000),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      return {
        success: false,
        description: '',
        error: `OpenAI Vision error (${response.status}): ${errorBody}`,
        durationMs: Date.now() - startTime,
      };
    }

    const data = (await response.json()) as Record<string, unknown>;
    const choice = (data.choices as Array<Record<string, unknown>>)?.[0];
    const message = choice?.message as Record<string, unknown> | undefined;
    const content =
      typeof message?.content === 'string' ? message.content : '';

    // 正文为空且因 token 上限被截断（思考过程耗尽输出预算）⇒ 如实失败归因，
    // 不再以 success:true + description:'' 静默返回（否则上层只能误报"模型不支持图片"）。
    if (!content.trim() && choice?.finish_reason === 'length') {
      const usage = data.usage as
        | { completion_tokens_details?: { reasoning_tokens?: number } }
        | undefined;
      const reasoningTokens =
        usage?.completion_tokens_details?.reasoning_tokens;
      return {
        success: false,
        description: '',
        error:
          `视觉模型未返回正文：输出被截断（finish_reason=length，max_tokens=${maxTokens} 已耗尽` +
          (typeof reasoningTokens === 'number'
            ? `，其中思考过程消耗 ${reasoningTokens} tokens`
            : '') +
          '）。请提高 max_tokens、关闭该模型的思考模式，或改用非思考型视觉模型。',
        model: typeof data.model === 'string' ? data.model : '',
        durationMs: Date.now() - startTime,
      };
    }

    return {
      success: true,
      description: content,
      model: typeof data.model === 'string' ? data.model : '',
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    return {
      success: false,
      description: '',
      error: `OpenAI Vision failed: ${(error as Error).message}`,
      durationMs: Date.now() - startTime,
    };
  }
}

/**
 * 视频生成（异步提交 + 轮询）
 *
 * 双路径支持：
 *   - SiliconFlow：POST /v1/video/submit → POST /v1/video/status
 *   - OpenAI 兼容：POST /video/generations → GET /video/generations/{taskId}
 */
export async function generateVideoMedia(
  host: OpenAIProviderMediaHost,
  params: VideoGenerationParams
): Promise<VideoGenerationResult> {
  const startTime = Date.now();
  const model = params.model || host.defaultModel || '';

  if (!model) {
    return {
      success: false,
      data: [],
      error: '未配置视频生成模型',
      durationMs: 0,
    };
  }

  if (!host.apiKey) {
    return {
      success: false,
      data: [],
      error: 'API Key 未配置',
      durationMs: 0,
    };
  }

  const isSiliconFlow = host.baseUrl.includes('api.siliconflow.cn');

  logger.info('OpenAIProvider.generateVideo()', {
    providerId: host.id,
    model,
    baseUrl: host.baseUrl,
    isSiliconFlow,
    prompt: params.prompt.slice(0, 80),
  });

  if (isSiliconFlow) {
    return generateVideoSiliconFlowMedia(host, params, model, startTime);
  }

  return generateVideoOpenAIMedia(host, params, model, startTime);
}

/** SiliconFlow 视频生成：POST /v1/video/submit → POST /v1/video/status */
async function generateVideoSiliconFlowMedia(
  host: OpenAIProviderMediaHost,
  params: VideoGenerationParams,
  model: string,
  startTime: number
): Promise<VideoGenerationResult> {
  const body: Record<string, unknown> = {
    model,
    prompt: params.prompt,
  };
  // 图生视频：优先用外部 URL；如果 imageUrl 是 localhost 且 imagePath 存在，转 base64
  if (params.imageUrl) {
    if (
      params.imageUrl.includes('localhost') ||
      params.imageUrl.includes('127.0.0.1')
    ) {
      if (params.imagePath) {
        const file = Bun.file(params.imagePath);
        const buffer = Buffer.from(await file.arrayBuffer());
        const ext = params.imagePath.split('.').pop()?.toLowerCase() || 'png';
        const mimeType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        body.image_url = `data:${mimeType};base64,${buffer.toString('base64')}`;
        logger.info('OpenAIProvider . localhost URL → base64', {
          path: params.imagePath,
          mimeType,
          sizeKb: Math.round(buffer.length / 1024),
        });
      }
      // 无 imagePath 则跳过图片（降级为文生视频）
    } else {
      body.image_url = params.imageUrl;
    }
  }
  if (params.seed !== undefined) body.seed = params.seed;

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${host.apiKey}`,
  };

  try {
    // 1. 提交任务
    let submitRes: Response;
    try {
      submitRes = await fetch(`${host.baseUrl}/video/submit`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (submitErr) {
      return {
        success: false,
        data: [],
        error: `SiliconFlow 视频提交网络异常: ${(submitErr as Error).message}`,
        durationMs: Date.now() - startTime,
      };
    }

    if (!submitRes.ok) {
      const errorBody = await submitRes.text();
      return {
        success: false,
        data: [],
        error: `SiliconFlow 视频提交失败 (${submitRes.status}): ${errorBody}`,
        durationMs: Date.now() - startTime,
      };
    }

    const submitData = (await submitRes.json()) as Record<string, unknown>;
    const requestId = submitData.requestId as string | undefined;

    if (!requestId) {
      return {
        success: false,
        data: [],
        error: `SiliconFlow 视频提交: 未返回 requestId, 响应: ${JSON.stringify(submitData)}`,
        durationMs: Date.now() - startTime,
      };
    }

    logger.info('SiliconFlow 视频任务已提交', { requestId, model });

    // 2. 轮询状态
    // Wan2.2-I2V-A14B 等大模型需 15-25 分钟，设置 30 分钟超时
    const SILICONFLOW_POLL_TIME = 30 * 60 * 1000;
    let pollInterval = 3000;
    let lastLogTime = startTime;
    let videoUrl = '';

    while (Date.now() - startTime < SILICONFLOW_POLL_TIME) {
      await new Promise((r) => setTimeout(r, pollInterval));
      pollInterval = Math.min(pollInterval * 1.3, 15000);

      // 每 2 分钟输出一次轮询进度日志
      const elapsed = Date.now() - startTime;
      if (elapsed - lastLogTime >= 2 * 60 * 1000) {
        lastLogTime = elapsed;
        logger.info('SiliconFlow 视频生成轮询中...', {
          requestId,
          elapsedMinutes: Math.round(elapsed / 60000),
        });
      }

      // 单次状态查询（超时或网络异常不崩溃，继续重试）
      let statusRes: Response;
      try {
        statusRes = await fetch(`${host.baseUrl}/video/status`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ requestId }),
          signal: AbortSignal.timeout(15000),
        });
      } catch (err) {
        logger.warn('SiliconFlow 视频状态查询网络异常，继续重试', {
          requestId,
          elapsedMinutes: Math.round((Date.now() - startTime) / 60000),
        });
        continue;
      }

      if (!statusRes.ok) {
        if (statusRes.status === 429) {
          await new Promise((r) => setTimeout(r, 10000));
          continue;
        }
        logger.warn('SiliconFlow 视频状态查询失败', {
          status: statusRes.status,
          requestId,
        });
        continue;
      }

      const statusData = (await statusRes.json()) as Record<string, unknown>;
      const state = statusData.status as string;

      if (state === 'Succeed') {
        const results = statusData.results as
          | Record<string, unknown>
          | undefined;
        const videos = results?.videos as
          | Array<Record<string, unknown>>
          | undefined;
        if (videos?.[0]?.url) {
          videoUrl = videos[0].url as string;
        }
        break;
      }

      if (state === 'Failed') {
        return {
          success: false,
          data: [],
          error: `SiliconFlow 视频生成失败: ${JSON.stringify(statusData.reason || statusData)}`,
          durationMs: Date.now() - startTime,
        };
      }

      // InQueue / InProgress — 继续轮询
    }

    if (!videoUrl) {
      return {
        success: false,
        data: [],
        error: `SiliconFlow 视频生成超时（超过 ${SILICONFLOW_POLL_TIME / 60000} 分钟）`,
        durationMs: Date.now() - startTime,
      };
    }

    // 3. 下载视频内容（带鉴权 header）
    let videoBuffer: Buffer | undefined;
    try {
      const downloadRes = await fetch(videoUrl, {
        headers: {
          Authorization: `Bearer ${host.apiKey}`,
        },
        signal: AbortSignal.timeout(300000),
      });
      if (downloadRes.ok) {
        const arrayBuf = await downloadRes.arrayBuffer();
        videoBuffer = Buffer.from(arrayBuf);
        logger.info('SiliconFlow 视频已下载', {
          requestId,
          sizeKb: Math.round(videoBuffer.length / 1024),
        });
      } else {
        logger.warn('SiliconFlow 视频下载失败', {
          requestId,
          status: downloadRes.status,
          statusText: downloadRes.statusText,
        });
      }
    } catch (downloadErr) {
      logger.warn('SiliconFlow 视频下载异常', {
        requestId,
        error: String(downloadErr),
      });
      // 下载失败不阻塞，仍返回 URL（buildToolResult 会回退到 fetch URL）
    }

    return {
      success: true,
      data: [{ url: videoUrl }],
      videoBuffer,
      durationMs: Date.now() - startTime,
      model,
    };
  } catch (error) {
    return {
      success: false,
      data: [],
      error: `SiliconFlow 视频生成异常: ${(error as Error).message}`,
      durationMs: Date.now() - startTime,
    };
  }
}

/** OpenAI 兼容视频生成：POST /video/generations → GET /video/generations/{taskId} */
async function generateVideoOpenAIMedia(
  host: OpenAIProviderMediaHost,
  params: VideoGenerationParams,
  model: string,
  startTime: number
): Promise<VideoGenerationResult> {
  const body: Record<string, unknown> = {
    model,
    prompt: params.prompt,
  };
  if (params.imageUrl) {
    if (
      params.imageUrl.includes('localhost') ||
      params.imageUrl.includes('127.0.0.1')
    ) {
      if (params.imagePath) {
        const file = Bun.file(params.imagePath);
        const buffer = Buffer.from(await file.arrayBuffer());
        const ext = params.imagePath.split('.').pop()?.toLowerCase() || 'png';
        const mimeType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        body.image_url = `data:${mimeType};base64,${buffer.toString('base64')}`;
      }
    } else {
      body.image_url = params.imageUrl;
    }
  }
  if (params.duration) body.duration = params.duration;
  if (params.aspectRatio) body.aspect_ratio = params.aspectRatio;
  if (params.negativePrompt) body.negative_prompt = params.negativePrompt;
  if (params.seed !== undefined) body.seed = params.seed;
  if (params.n) body.n = params.n;

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${host.apiKey}`,
  };

  try {
    const submitRes = await fetch(`${host.baseUrl}/video/generations`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });

    if (!submitRes.ok) {
      const errorBody = await submitRes.text();
      return {
        success: false,
        data: [],
        error: `视频生成 API 错误 (${submitRes.status}): ${errorBody}`,
        durationMs: Date.now() - startTime,
      };
    }

    const submitData = (await submitRes.json()) as Record<string, unknown>;
    const taskId = (submitData.id ||
      submitData.task_id ||
      submitData.request_id) as string | undefined;

    if (!taskId) {
      const videoUrl = extractVideoUrl(submitData);
      if (videoUrl) {
        return {
          success: true,
          data: [{ url: videoUrl }],
          durationMs: Date.now() - startTime,
          model,
        };
      }
      return {
        success: false,
        data: [],
        error: '视频生成: 未返回任务 ID',
        durationMs: Date.now() - startTime,
      };
    }

    const statusUrl = `${host.baseUrl}/video/generations/${taskId}`;
    const OPENAI_POLL_TIME = 5 * 60 * 1000;
    let pollInterval = 2000;
    let videoUrl = '';

    while (Date.now() - startTime < OPENAI_POLL_TIME) {
      await new Promise((r) => setTimeout(r, pollInterval));
      pollInterval = Math.min(pollInterval * 1.5, 10000);

      const statusRes = await fetch(statusUrl, {
        headers,
        signal: AbortSignal.timeout(15000),
      });

      if (!statusRes.ok) {
        if (statusRes.status === 429) {
          await new Promise((r) => setTimeout(r, 10000));
          continue;
        }
        continue;
      }

      const status = (await statusRes.json()) as Record<string, unknown>;
      const state = (status.status || status.state) as string;

      if (
        state === 'completed' ||
        state === 'succeeded' ||
        state === 'COMPLETED'
      ) {
        videoUrl = extractVideoUrl(status);
        break;
      }
      if (state === 'failed' || state === 'FAILED' || state === 'error') {
        return {
          success: false,
          data: [],
          error: `视频生成失败: ${JSON.stringify(status.error || status.message || status)}`,
          durationMs: Date.now() - startTime,
        };
      }
    }

    if (!videoUrl) {
      return {
        success: false,
        data: [],
        error: '视频生成超时（超过 5 分钟）',
        durationMs: Date.now() - startTime,
      };
    }

    // 下载视频内容（带鉴权 header）
    let videoBuffer: Buffer | undefined;
    try {
      const downloadRes = await fetch(videoUrl, {
        headers: { Authorization: `Bearer ${host.apiKey}` },
        signal: AbortSignal.timeout(300000),
      });
      if (downloadRes.ok) {
        const arrayBuf = await downloadRes.arrayBuffer();
        videoBuffer = Buffer.from(arrayBuf);
      }
    } catch (err) {
      // 下载失败不阻塞
    }

    return {
      success: true,
      data: [{ url: videoUrl }],
      videoBuffer,
      durationMs: Date.now() - startTime,
      model,
    };
  } catch (error) {
    return {
      success: false,
      data: [],
      error: `视频生成失败: ${(error as Error).message}`,
      durationMs: Date.now() - startTime,
    };
  }
}

/** 从多种响应格式中提取视频 URL */
function extractVideoUrl(data: Record<string, unknown>): string {
  // 常见格式: { video: { url: "..." } }
  const video = data.video as Record<string, unknown> | undefined;
  if (video?.url) return video.url as string;

  // { output: { video: "..." } }
  const output = data.output as Record<string, unknown> | undefined;
  if (output?.video) return output.video as string;
  if (output?.url) return output.url as string;

  // { data: [{ url: "..." }] }
  const dataArr = data.data as Array<Record<string, unknown>> | undefined;
  if (dataArr?.[0]?.url) return dataArr[0].url as string;

  // { result: { video: { url: "..." } } }
  const result = data.result as Record<string, unknown> | undefined;
  if (result?.video) {
    const rv = result.video as Record<string, unknown>;
    if (rv.url) return rv.url as string;
  }

  // { url: "..." }
  if (data.url) return data.url as string;

  return '';
}

