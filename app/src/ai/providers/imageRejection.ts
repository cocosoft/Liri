import { AppError } from '@openliri/infra/error';

const IMAGE_REJECTION_STATUSES: ReadonlySet<number> = new Set([
  400, 413, 415, 422,
]);

const IMAGE_REJECTION_PATTERNS: readonly RegExp[] = [
  /(?:image|images|vision|multimodal)[^\n]{0,100}(?:not\s+support(?:ed)?|unsupported|not\s+allowed|not\s+enabled|disabled|invalid)/i,
  /(?:unsupported|invalid|does\s+not\s+support|not\s+support(?:ed)?|cannot\s+accept)[^\n]{0,100}(?:image|images|vision|multimodal)/i,
  /\bimage_url\b/i,
  /"code"\s*:\s*"[^"]*(?:image|vision)[^"]*"/i,
  /"type"\s*:\s*"[^"]*(?:image|vision)[^"]*"/i,
];

/**
 * 2026-12-26（Phase 11，对标 DSH compaction-image-offload）：
 * 根据 provider HTTP 错误状态与错误体判断是否为“图片输入被拒绝”。
 * 只接受明确的图片/视觉/多模态拒绝语义；普通 context length / 500 不触发。
 */
export function isImageInputRejection(status: number, body: string): boolean {
  if (!IMAGE_REJECTION_STATUSES.has(status)) return false;
  const text = String(body ?? '');
  if (!/image|vision|multimodal/i.test(text)) return false;
  return IMAGE_REJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

/** 识别 provider 在错误上下文里标记的图片拒绝 AppError */
export function isImageRejectionError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const context = error.context as { imageRejected?: unknown } | undefined;
  return context?.imageRejected === true;
}
