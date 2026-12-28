// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具结果图片直连（T-11 Phase B1，2026-12-18）
 *
 * 单一判定点 + 请求构建层能力门：
 * 1. `resolveToolResultImageSupport(model, protocol)`：
 *    - 模型能力读 DB `model_registry.capabilities` 的 `vision` 位（含 UUID 别名解析，
 *      禁止按模型名硬编码）；
 *    - 协议支持位：`anthropic`（`tool_result` content 支持 image block）与 `openai`
 *      （OpenAI 兼容协议的 tool 消息不能内嵌图片 ⇒ 由本模块在工具批次后追加带图 user 消息）；
 *    - 任一不满足 ⇒ 不支持。
 * 2. `prepareToolResultImagesForRequest(messages, model, options)`：
 *    - 仅当消息带 `toolResultImages` 时才进入（无图片 ⇒ 原样返回，零行为变化）；
 *    - 预算按**最新优先**分配：超限时省略较旧图片（对齐 DSH `offloadedImagePrefixCount`），
 *      并为被省略/非法的图片追加模型可见占位（路径 + `image_analysis` 提示），不静默丢图；
 *    - `anthropic`：校验受管路径/常规文件/字节与数量配额 → 读取 base64 → 写入该 tool
 *      消息的 `multimodal`（text + image_url data URI），并移除 `toolResultImages`；
 *    - `openai`：tool 消息剥离图片引用保持纯文本，工具批次末尾追加一条带 `multimodal`
 *      图片的 user 消息（已实测 DeepSeek `/chat/completions` 接受该序列）；
 *    - 不支持 / 单图不合法 / 超限：剥离图片引用（fail-closed），保持文本通道；文本未含
 *      Phase A 提示时追加可照抄的 `image_analysis(...)` 提示（document_render 文本自带提示
 *      ⇒ 请求体与现状逐字节一致）；结构化事件记录（不静默）。
 */

import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  isPathWithin,
  resolveMediaImagesRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { normalizeVisionImage } from '@openliri/infra/media/image/visionImageNormalizer';
import {
  MAX_TOOL_RESULT_IMAGE_BYTES,
  MAX_TOOL_RESULT_IMAGES_PER_REQUEST,
  MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES,
} from '@openliri/infra/constants/mediaLimits';
import type { ContentPart } from '@openliri/infra/utils/aiContract';
import type { ChatMessage } from './models/types';
import type { ToolResultImage } from '@openliri/infra/utils/toolContract';
import { ModelCapability } from './models/types';
import {
  getModelImageLimits,
  type ModelImageLimits,
} from './models/modelImageLimits';
import { modelPricingService } from './models/ModelPricingService';
import { resolveModelIdentifier } from './models/resolveModelIdentifier';

const logger = getLogger('ai:toolResultImages');

const SUPPORTED_TOOL_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const FALLBACK_HINT_MARKER = 'image_analysis(';

/** 支持工具结果图片的传输协议（openai = OpenAI 兼容，走工具批次后的 user 附图消息） */
const SUPPORTED_IMAGE_PROTOCOLS: ReadonlySet<string> = new Set([
  'anthropic',
  'openai',
]);

/** OpenAI 兼容协议：工具结果图片后续用户消息的引导语 */
const OPENAI_TOOL_IMAGE_HEADER =
  '以下是工具结果附带的图片（按读取顺序；需要细节可用 image_analysis 工具查看原文件）：';

export interface ToolResultImageSupport {
  supported: boolean;
  reason?: string;
  resolvedModel?: string;
}

export interface ToolResultImageOffloadDecision {
  protocol: string;
  resolvedModel?: string;
  attached: number;
  omitted: Array<{ path: string; reason: string }>;
}

export interface PrepareToolResultImageOptions {
  protocol?: string;
  /** 测试注入用：默认 `[resolveTempDir(), resolveMediaImagesRoot()]` */
  allowedRoots?: readonly string[];
  /**
   * 2026-12-26（Phase 11）：provider 拒绝图片输入后的强制 offload。
   * 剥离全部工具结果图片并附可见占位提示，不读取图片文件。
   */
  forceOffloadAll?: boolean;
  /** 有图片被省略/拒绝时回调（供调用方落 `context/image-offload` 事件） */
  onImageOffload?: (decision: ToolResultImageOffloadDecision) => void;
}

/** 请求中是否包含待处理的工具结果图片引用 */
export function hasToolResultImages(messages: ChatMessage[]): boolean {
  return messages.some((m) => (m.toolResultImages?.length ?? 0) > 0);
}

/** 请求中是否包含用户手工附图（multimodal image_url 块） */
export function hasMultimodalImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) =>
      Array.isArray(m.multimodal) &&
      m.multimodal.some((part) => part.type === 'image_url')
  );
}

/** 请求中是否存在任何 provider 可见图片（工具结果图片或用户附图） */
export function hasProviderVisibleImages(messages: ChatMessage[]): boolean {
  return hasToolResultImages(messages) || hasMultimodalImages(messages);
}

/**
 * 2026-12-26（Phase 14）：provider 拒绝图片后的单次重试前，剥离用户 multimodal 图片块。
 * 保留 text 块；若消息只有图片则删除 multimodal 并回落 content 文本 + 可见占位提示。
 */
export function stripMultimodalImagesForRetry(
  messages: ChatMessage[],
  options: {
    protocol?: string;
    model?: string;
    onImageOffload?: (decision: ToolResultImageOffloadDecision) => void;
  }
): ChatMessage[] {
  let stripped = 0;
  const out = messages.map((message) => {
    const parts = message.multimodal;
    if (!Array.isArray(parts) || parts.length === 0) return message;
    const images = parts.filter((part) => part.type === 'image_url');
    if (images.length === 0) return message;
    stripped += images.length;
    const textParts = parts.filter((part) => part.type !== 'image_url');
    const placeholder =
      `\n[图片未随请求发送（当前模型/协议拒绝图片输入）：已省略 ${images.length} 张图片；` +
      `可用 image_analysis(inputPath, action="vision") 查看或重新上传]`;
    if (textParts.length === 0) {
      const rest: ChatMessage = { ...message };
      delete rest.multimodal;
      return {
        ...rest,
        content: `${message.content ?? ''}${placeholder}`,
      };
    }
    const placeholderPart: ContentPart = {
      type: 'text',
      text: placeholder.trim(),
    };
    return {
      ...message,
      multimodal: [...textParts, placeholderPart],
    };
  });
  if (stripped > 0) {
    options.onImageOffload?.({
      protocol: options.protocol ?? 'anthropic',
      resolvedModel: options.model,
      attached: 0,
      omitted: Array.from({ length: stripped }, () => ({
        path: 'inline-image',
        reason: 'provider_rejected',
      })),
    });
    logger.warn('image_input:provider_rejected_offload', {
      modelId: options.model,
      protocol: options.protocol ?? 'anthropic',
      stripped,
    });
  }
  return out;
}

interface ImageBudget {
  count: number;
  totalBytes: number;
}

interface ImageLoadOutcome {
  part?: ContentPart;
  bytes: number;
  skipReason?: string;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  downscaled?: boolean;
}

interface SelectedImagePart {
  ref: ToolResultImage;
  part: ContentPart;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  downscaled?: boolean;
}

interface SkippedImage {
  ref: ToolResultImage;
  reason: string;
}

interface ImageSelection {
  itemsByMessage: Map<number, SelectedImagePart[]>;
  skippedByMessage: Map<number, SkippedImage[]>;
  attached: number;
  stripped: number;
  totalBytes: number;
  skippedReasons: Set<string>;
}

/**
 * 能力门：当前模型 + 协议是否接受工具结果图片块。
 * DB 读失败/模型未登记/未声明 vision ⇒ 不支持（fail-closed 回落文本）。
 */
export async function resolveToolResultImageSupport(
  modelId: string | undefined,
  protocol: string
): Promise<ToolResultImageSupport> {
  if (!SUPPORTED_IMAGE_PROTOCOLS.has(protocol)) {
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
  roots: readonly string[],
  limits: ModelImageLimits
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
    // P1-3：请求前按像素/字节预算规范化（限内小图 pass-through 零改动）；
    // 同文件跨轮请求命中变体缓存（path+mtime+size+规范化参数），不重复 sharp 解码/编码
    const normalized = await normalizeVisionImage(buffer, mime, {
      maxPixels: limits.maxPixels,
      maxBytes: limits.maxBytes,
      maxSide: limits.maxSide,
      cacheKey: `tool|${image.path}|${info.mtimeMs}|${info.size}|${mime}|${limits.maxPixels}|${limits.maxBytes}`,
    });
    return {
      part: {
        type: 'image_url',
        image_url: {
          url: `data:${normalized.mimeType};base64,${normalized.buffer.toString('base64')}`,
        },
      },
      bytes: normalized.buffer.length,
      width: normalized.width,
      height: normalized.height,
      originalWidth: normalized.originalWidth,
      originalHeight: normalized.originalHeight,
      downscaled: normalized.downscaled,
    };
  } catch {
    // @ignore-catch — 文件缺失/不可读 ⇒ 该图跳过（回落文本，不阻断请求）
    return { bytes: 0, skipReason: 'file_unreadable' };
  }
}

function describeSkipReason(reason: string): string {
  switch (reason) {
    case 'path_not_allowed':
      return '路径不在受管图片目录内';
    case 'not_regular_file':
      return '不是常规文件';
    case 'image_too_large':
      return `超过单图 ${MAX_TOOL_RESULT_IMAGE_BYTES / (1024 * 1024)}MB 上限`;
    case 'mime_unsupported':
      return '格式不受支持（仅支持 PNG/JPEG/WebP/GIF）';
    case 'file_unreadable':
      return '文件不可读';
    case 'image_count_limit':
      return `单次请求最多附带 ${MAX_TOOL_RESULT_IMAGES_PER_REQUEST} 张图片，较旧图片被省略`;
    case 'total_bytes_limit':
      return `单次请求图片总字节超过 ${
        MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES / (1024 * 1024)
      }MB，较旧图片被省略`;
    default:
      return '图片未能附带';
  }
}

function buildSkippedPlaceholder(skipped: SkippedImage): string {
  const quoted = JSON.stringify(skipped.ref.path);
  return (
    `\n[图片未随请求发送（${describeSkipReason(skipped.reason)}）：` +
    `${skipped.ref.path}；可用 image_analysis(inputPath=${quoted}, action="vision") 查看]`
  );
}

function appendSkippedPlaceholders(
  content: string,
  skipped: SkippedImage[] | undefined
): string {
  if (!skipped || skipped.length === 0) return content;
  return content + skipped.map(buildSkippedPlaceholder).join('');
}

/**
 * 按“最新优先”把工具结果图片装入预算：从最新消息往前分配，
 * 预算耗尽后剩余（更旧的）图片记为省略（附原因占位），不再读取文件。
 */
async function selectImagesNewestFirst(
  messages: ChatMessage[],
  roots: readonly string[],
  limits: ModelImageLimits
): Promise<ImageSelection> {
  const itemsByMessage = new Map<number, SelectedImagePart[]>();
  const skippedByMessage = new Map<number, SkippedImage[]>();
  const skippedReasons = new Set<string>();
  const budget: ImageBudget = { count: 0, totalBytes: 0 };
  let attached = 0;
  let stripped = 0;
  let blockedReason: string | null = null;

  const recordSkip = (
    messageIndex: number,
    ref: ToolResultImage,
    reason: string
  ): void => {
    stripped += 1;
    const list = skippedByMessage.get(messageIndex) ?? [];
    list.push({ ref, reason });
    skippedByMessage.set(messageIndex, list);
    skippedReasons.add(reason);
  };

  for (let mi = messages.length - 1; mi >= 0; mi -= 1) {
    const message = messages[mi];
    const refs = message?.toolResultImages;
    if (!refs || refs.length === 0) continue;
    for (const ref of refs) {
      if (blockedReason) {
        recordSkip(mi, ref, blockedReason);
        continue;
      }
      if (budget.count >= MAX_TOOL_RESULT_IMAGES_PER_REQUEST) {
        blockedReason = 'image_count_limit';
        recordSkip(mi, ref, blockedReason);
        continue;
      }
      const loaded = await loadToolImage(ref, roots, limits);
      if (!loaded.part) {
        recordSkip(mi, ref, loaded.skipReason ?? 'image_rejected');
        continue;
      }
      if (
        budget.totalBytes + loaded.bytes >
        MAX_TOOL_RESULT_TOTAL_IMAGE_BYTES
      ) {
        blockedReason = 'total_bytes_limit';
        recordSkip(mi, ref, blockedReason);
        continue;
      }
      const items = itemsByMessage.get(mi) ?? [];
      items.push({
        ref,
        part: loaded.part,
        width: loaded.width,
        height: loaded.height,
        originalWidth: loaded.originalWidth,
        originalHeight: loaded.originalHeight,
        downscaled: loaded.downscaled,
      });
      itemsByMessage.set(mi, items);
      budget.count += 1;
      budget.totalBytes += loaded.bytes;
      attached += 1;
    }
  }

  return {
    itemsByMessage,
    skippedByMessage,
    attached,
    stripped,
    totalBytes: budget.totalBytes,
    skippedReasons,
  };
}

/** 图片被降采样时给模型的坐标换算提示（对齐 DSH `formatImageReadOutput`） */
function formatImageScaleHint(item: SelectedImagePart): string {
  if (
    !item.downscaled ||
    !item.originalWidth ||
    !item.originalHeight ||
    !item.width ||
    !item.height
  ) {
    return '';
  }
  const x = (item.originalWidth / item.width).toFixed(2);
  const y = (item.originalHeight / item.height).toFixed(2);
  const advice = x === y ? `坐标乘 ${x}` : `x 坐标乘 ${x}、y 坐标乘 ${y}`;
  return (
    `（已缩小至 ${item.width}x${item.height}；${advice} ` +
    `可换算回原图 ${item.originalWidth}x${item.originalHeight}）`
  );
}

/** Anthropic：图片块写入该 tool 消息的 multimodal（tool_result content） */
function buildAnthropicMessages(
  messages: ChatMessage[],
  selection: ImageSelection
): ChatMessage[] {
  return messages.map((message, index) => {
    const refs = message.toolResultImages;
    if (!refs || refs.length === 0) return message;
    const rest = stripToolResultImages(message);
    const items = selection.itemsByMessage.get(index) ?? [];
    const scaleNotes = items
      .map(formatImageScaleHint)
      .filter(Boolean)
      .join('\n');
    const content =
      appendSkippedPlaceholders(
        rest.content ?? '',
        selection.skippedByMessage.get(index)
      ) + (scaleNotes ? `\n${scaleNotes}` : '');
    if (items.length === 0) return { ...rest, content };
    return {
      ...rest,
      content,
      multimodal: [
        { type: 'text', text: content },
        ...items.map((item) => item.part),
      ],
    };
  });
}

/**
 * OpenAI 兼容：tool 消息保持纯文本（协议不允许 tool content 为数组），
 * 在连续 tool 批次结束后追加一条带图片的 user 消息。
 */
function buildOpenAiMessages(
  messages: ChatMessage[],
  selection: ImageSelection
): ChatMessage[] {
  const out: ChatMessage[] = [];
  let pending: SelectedImagePart[] = [];

  const flush = (): void => {
    if (pending.length === 0) return;
    const parts: ContentPart[] = [
      { type: 'text', text: OPENAI_TOOL_IMAGE_HEADER },
    ];
    for (const item of pending) {
      parts.push({
        type: 'text',
        text:
          `图片文件：${item.ref.path}` +
          (item.ref.mimeType ? `（${item.ref.mimeType}）` : '') +
          formatImageScaleHint(item),
      });
      parts.push(item.part);
    }
    out.push({
      role: 'user',
      content: OPENAI_TOOL_IMAGE_HEADER,
      multimodal: parts,
    });
    pending = [];
  };

  for (const [index, message] of messages.entries()) {
    const refs = message.toolResultImages;
    if (refs && refs.length > 0) {
      const rest = stripToolResultImages(message);
      const content = appendSkippedPlaceholders(
        rest.content ?? '',
        selection.skippedByMessage.get(index)
      );
      out.push({ ...rest, content });
      const items = selection.itemsByMessage.get(index);
      if (items && items.length > 0) pending.push(...items);
    } else {
      out.push(message);
    }
    const next = messages[index + 1];
    if (!next || next.role !== 'tool') flush();
  }
  flush();
  return out;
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

  if (options?.forceOffloadAll === true) {
    let stripped = 0;
    const omitted: Array<{ path: string; reason: string }> = [];
    const out = messages.map((message) => {
      const refs = message.toolResultImages;
      if (!refs || refs.length === 0) return message;
      const rest = stripToolResultImages(message);
      stripped += refs.length;
      for (const ref of refs) {
        omitted.push({ path: ref.path, reason: 'provider_rejected' });
      }
      return {
        ...rest,
        content: ensureFallbackHint(rest.content ?? '', refs[0]?.path),
      };
    });
    if (stripped > 0) {
      options.onImageOffload?.({
        protocol,
        resolvedModel: modelId,
        attached: 0,
        omitted,
      });
      logger.warn('tool_result_image:provider_rejected_offload', {
        modelId,
        protocol,
        stripped,
      });
    }
    return out;
  }

  const support = await resolveToolResultImageSupport(modelId, protocol);
  const roots = options?.allowedRoots ?? [
    resolveTempDir(),
    resolveMediaImagesRoot(),
  ];

  if (!support.supported) {
    let stripped = 0;
    const out = messages.map((message) => {
      const refs = message.toolResultImages;
      if (!refs || refs.length === 0) return message;
      const rest = stripToolResultImages(message);
      stripped += refs.length;
      return {
        ...rest,
        content: ensureFallbackHint(rest.content ?? '', refs[0]?.path),
      };
    });
    logger.info('tool_result_image:stripped', {
      modelId,
      resolvedModel: support.resolvedModel,
      reason: support.reason,
      stripped,
    });
    return out;
  }

  const imageLimits = getModelImageLimits(support.resolvedModel ?? modelId);
  const selection = await selectImagesNewestFirst(messages, roots, imageLimits);
  const out =
    protocol === 'openai'
      ? buildOpenAiMessages(messages, selection)
      : buildAnthropicMessages(messages, selection);

  if (selection.stripped > 0 && options?.onImageOffload) {
    const omitted: Array<{ path: string; reason: string }> = [];
    for (const list of selection.skippedByMessage.values()) {
      for (const item of list) {
        omitted.push({ path: item.ref.path, reason: item.reason });
      }
    }
    options.onImageOffload({
      protocol,
      resolvedModel: support.resolvedModel,
      attached: selection.attached,
      omitted,
    });
  }

  logger.info('tool_result_image:attached', {
    modelId,
    resolvedModel: support.resolvedModel,
    protocol,
    attached: selection.attached,
    stripped: selection.stripped,
    totalBytes: selection.totalBytes,
    skipReasons: [...selection.skippedReasons],
  });
  return out;
}
