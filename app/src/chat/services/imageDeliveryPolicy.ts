// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 图片投递策略（纯函数，无 IO / 无日志 / 无副作用）
 *
 * 决定用户附图走「多模态直连」还是回落今天的 `image_analysis` 工具链。
 * 回落式设计：任一条件不满足即退回既有路径，不新增配置开关。
 */

import { DEFAULT_MAX_VISION_BYTES } from '@openliri/tool-media';

export type ImageDelivery = 'web-native' | 'tool-bridge' | 'reject';

export interface ImageDeliveryInput {
  sizeBytes: number;
  mime: string;
  /** 来自 model_registry.capabilities；undefined/读取失败按 false 处理 */
  visionCapable: boolean | undefined;
  /** 当前 provider 的传输协议是否已支持图片（由 helper 按 providerType 判定） */
  protocolSupportsImages: boolean;
}

/** 直连前缩放目标：超过 2MB 先缩放（仅 web-native 路径使用） */
export const SHRINK_TARGET_BYTES = 2 * 1024 * 1024;

/** 三家协议通用图片 MIME 交集（gif/tiff/bmp 保守回落工具链） */
const NATIVE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/**
 * 图片投递决策表（自上而下短路）
 *
 * 1. 能力位不可靠 → 回落工具链
 * 2. 协议未打通 → 回落工具链
 * 3. 超过 20MB 硬上限 → 明确拒绝
 * 4. MIME 不在白名单 → 回落工具链
 * 5. 其余 → 多模态直连（>2MB 由 helper 先缩放）
 */
export function decideImageDelivery(input: ImageDeliveryInput): ImageDelivery {
  if (input.visionCapable !== true) return 'tool-bridge';
  if (input.protocolSupportsImages !== true) return 'tool-bridge';
  if (input.sizeBytes > DEFAULT_MAX_VISION_BYTES) return 'reject';
  if (!NATIVE_IMAGE_MIMES.has(input.mime)) return 'tool-bridge';
  return 'web-native';
}

/**
 * 本批已打通图片直连的 providerType（协议维度，禁止按模型名判定）
 *
 * - OpenAI 兼容（ChatCompletionsTransport）
 * - anthropic（Messages API）
 * - google / vertex（Gemini）
 * - ollama / bedrock / 未知类型 ⇒ false（回落工具链）
 */
const IMAGE_NATIVE_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  'firstparty',
  'openai',
  'deepseek',
  'azure',
  'grok',
  'moonshot',
  'llamacpp',
  'custom',
  'openrouter',
  'siliconflow',
  'together',
  'fireworks',
  'groq',
  'zhipu',
  'qwen',
  'qianfan',
  'anthropic',
  'google',
  'vertex',
]);

export function protocolSupportsImages(
  providerType: string | undefined
): boolean {
  if (!providerType) return false;
  return IMAGE_NATIVE_PROVIDER_TYPES.has(providerType.trim().toLowerCase());
}
