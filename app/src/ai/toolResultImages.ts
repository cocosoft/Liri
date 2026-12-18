// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具结果图片直连（T-11 Phase B1，2026-12-18）
 *
 * 单一判定点 + 请求构建层能力门：
 * 1. `resolveToolResultImageSupport(model, protocol)`：
 *    - 模型能力读 DB `model_registry.capabilities` 的 `vision` 位（含 UUID 别名解析，
 *      禁止按模型名硬编码）；
 *    - 协议支持位：B1 仅 `anthropic`（`tool_result` content 支持 image block）；
 *    - 任一不满足 ⇒ 不支持。
 * 2. `prepareToolResultImagesForRequest(messages, model, options)`：
 *    - 仅当消息带 `toolResultImages` 时才进入（无图片 ⇒ 原样返回，零行为变化）；
 *    - 支持：校验受管路径/常规文件/字节与数量配额 → 读取 base64 → 写入 `multimodal`
 *      （text + image_url data URI），并移除 `toolResultImages`；
 *    - 不支持 / 单图不合法 / 超限：剥离图片引用（fail-closed），保持文本通道；文本未含
 *      Phase A 提示时追加可照抄的 `image_analysis(...)` 提示（document_render 文本自带提示
 *      ⇒ 请求体与现状逐字节一致）；结构化事件记录（不静默）。
 */

import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  isPathWithin,
  MEDIA_IMAGES_ROOT,
  resolveTempDir,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import {
  MAX_TOOL_RESULT_IMAGE_BYTES,
  MAX_TOOL_RESULT_IMAGES_PER_REQUEST,
  MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES,
} from '@openliri/infra/constants/mediaLimits';
import type { ContentPart } from '@openliri/infra/utils/aiContract';
import type { ChatMessage } from './models/types';
import type { ToolResultImage } from '@openliri/infra/utils/toolContract';
import { ModelCapability } from './models/types';
import { modelPricingService } from './models/ModelPricingService';
import { resolveModelIdentifier } from './models/resolveModelIdentifier';

const logger = getLogger('ai:toolResultImages');

const SUPPORTED_TOOL_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const FALLBACK_HINT_MARKER = 'image_analysis(';

export interface ToolResultImageSupport {
  supported: boolean;
  reason?: string;
  resolvedModel?: string;
}

export interface PrepareToolResultImageOptions {
  protocol?: string;
  /** 测试注入用：默认 `[resolveTempDir(), MEDIA_IMAGES_ROOT]` */
  allowedRoots?: readonly string[];
}

interface ImageBudget {
  count: number;
  totalBytes: number;
}

interface ImageLoadOutcome {
  part?: ContentPart;
  bytes: number;
  skipReason?: string;
}

/**
 * 能力门：当前模型 + 协议是否接受工具结果图片块。
 * DB 读失败/模型未登记/未声明 vision ⇒ 不支持（fail-closed 回落文本）。
 */
export async function resolveToolResultImageSupport(
  modelId: string | undefined,
  protocol: string
): Promise<ToolResultImageSupport> {
  if (protocol !== 'anthropic') {
    return { supported: false, reason: 'protocol_unsupported' };
  }
  const resolved = await resolveModelIdentifier(modelId);
  if (!resolved.model) {
    return { supported: false, reason: 'model_unresolved' };
  }
  try {
    await modelPricingService.initialize();
    const record = await modelPricingService.getPricing(resolved.model);
    if (!record) {
      return {
        supported: false,
        reason: 'model_not_registered',
        resolvedModel: resolved.model,
      };
    }
    if (!record.capabilities.includes(ModelCapability.VISION)) {
      return {
        supported: false,
        reason: 'vision_not_declared',
        resolvedModel: resolved.model,
      };
    }
    return { supported: true, resolvedModel: resolved.model };
  } catch {
    // @ignore-catch — 读库失败 ⇒ 按不支持处理（回落文本通道，不阻断请求）
    return {
      supported: false,
      reason: 'capability_lookup_failed',
      resolvedModel: resolved.model,
    };
  }
}

function isAllowedImagePath(path: string, roots: readonly string[]): boolean {
  if (!isAbsolute(path)) return false;
  return roots.some((root) => isPathWithin(root, path));
}

async function loadToolImage(
  image: ToolResultImage,
  roots: readonly string[]
): Promise<ImageLoadOutcome> {
  if (!isAllowedImagePath(image.path, roots)) {
    return { bytes: 0, skipReason: 'path_not_allowed' };
  }
  try {
    const info = await lstat(image.path);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { bytes: 0, skipReason: 'not_regular_file' };
    }
    if (info.size <= 0 || info.size > MAX_TOOL_RESULT_IMAGE_BYTES) {
      return { bytes: info.size, skipReason: 'image_too_large' };
    }
    const buffer = await readFile(image.path);
    const detected = imageFormatDetector.detectFormat(buffer);
    const mime = detected?.mimeType ?? image.mimeType ?? '';
    if (!SUPPORTED_TOOL_IMAGE_MIMES.has(mime)) {
      return { bytes: buffer.length, skipReason: 'mime_unsupported' };
    }
    return {
      part: {
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` },
      },
      bytes: buffer.length,
    };
  } catch {
    // @ignore-catch — 文件缺失/不可读 ⇒ 该图跳过（回落文本，不阻断请求）
    return { bytes: 0, skipReason: 'file_unreadable' };
  }
}

async function materializeToolImages(
  refs: readonly ToolResultImage[],
  roots: readonly string[],
  budget: ImageBudget
): Promise<{ parts: ContentPart[]; skippedReasons: string[] }> {
  const parts: ContentPart[] = [];
  const skippedReasons: string[] = [];
  for (const ref of refs) {
    if (budget.count >= MAX_TOOL_RESULT_IMAGES_PER_REQUEST) {
      skippedReasons.push('image_count_limit');
      break;
    }
    const loaded = await loadToolImage(ref, roots);
    if (!loaded.part) {
      skippedReasons.push(loaded.skipReason ?? 'image_rejected');
      continue;
    }
    if (budget.totalBytes + loaded.bytes > MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES) {
      skippedReasons.push('total_bytes_limit');
      break;
    }
    parts.push(loaded.part);
    budget.count++;
    budget.totalBytes += loaded.bytes;
  }
  return { parts, skippedReasons };
}

function ensureFallbackHint(
  content: string,
  firstPath: string | undefined
): string {
  if (content.includes(FALLBACK_HINT_MARKER) || !firstPath) return content;
  return (
    `${content}\n\n[图片未随工具结果发送：当前模型/协议不支持工具结果图片输入；` +
    `可用 image_analysis(inputPath=${JSON.stringify(firstPath)}, action="vision") 查看图片]`
  );
}

function stripToolResultImages(message: ChatMessage): ChatMessage {
  const rest: ChatMessage = { ...message };
  delete rest.toolResultImages;
  return rest;
}

async function prepareSupportedMessage(
  message: ChatMessage,
  refs: readonly ToolResultImage[],
  roots: readonly string[],
  budget: ImageBudget
): Promise<{
  message: ChatMessage;
  attached: number;
  skipped: number;
  skippedReasons: string[];
}> {
  const rest = stripToolResultImages(message);
  const { parts, skippedReasons } = await materializeToolImages(
    refs,
    roots,
    budget
  );
  if (parts.length === 0) {
    return {
      message: rest,
      attached: 0,
      skipped: refs.length,
      skippedReasons,
    };
  }
  return {
    message: {
      ...rest,
      multimodal: [{ type: 'text', text: rest.content ?? '' }, ...parts],
    },
    attached: parts.length,
    skipped: refs.length - parts.length,
    skippedReasons,
  };
}

/**
 * 请求构建层能力门：把工具结果图片引用按能力转成 `multimodal` 图片块，或剥离回落文本。
 * 无图片引用的请求原样返回（不克隆、不改写）。
 */
export async function prepareToolResultImagesForRequest(
  messages: ChatMessage[],
  modelId: string | undefined,
  options?: PrepareToolResultImageOptions
): Promise<ChatMessage[]> {
  const hasImages = messages.some((m) => (m.toolResultImages?.length ?? 0) > 0);
  if (!hasImages) return messages;

  const protocol = options?.protocol ?? 'anthropic';
  const support = await resolveToolResultImageSupport(modelId, protocol);
  const roots = options?.allowedRoots ?? [resolveTempDir(), MEDIA_IMAGES_ROOT];
  const budget: ImageBudget = { count: 0, totalBytes: 0 };
  const skipReasons = new Set<string>();
  let attached = 0;
  let stripped = 0;
  const out: ChatMessage[] = [];

  for (const message of messages) {
    const refs = message.toolResultImages;
    if (!refs || refs.length === 0) {
      out.push(message);
      continue;
    }
    if (!support.supported) {
      const rest = stripToolResultImages(message);
      out.push({
        ...rest,
        content: ensureFallbackHint(rest.content ?? '', refs[0]?.path),
      });
      stripped += refs.length;
      continue;
    }
    const result = await prepareSupportedMessage(message, refs, roots, budget);
    out.push(result.message);
    attached += result.attached;
    stripped += result.skipped;
    for (const reason of result.skippedReasons) skipReasons.add(reason);
  }

  if (!support.supported) {
    logger.info('tool_result_image:stripped', {
      modelId,
      resolvedModel: support.resolvedModel,
      reason: support.reason,
      stripped,
    });
  } else {
    logger.info('tool_result_image:attached', {
      modelId,
      resolvedModel: support.resolvedModel,
      attached,
      stripped,
      totalBytes: budget.totalBytes,
      skipReasons: [...skipReasons],
    });
  }
  return out;
}
