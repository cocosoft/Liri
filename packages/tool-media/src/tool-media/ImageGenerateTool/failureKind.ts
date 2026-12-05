// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `image_generate` 失败归因（INV-EC-O2，2026-12-05）。
 *
 * 背景：近 7 天真机复扫中 `image_generate` 的 13 次失败全部 `failureKind` 为空
 * （402 余额不足 / Provider not found），事件层无法区分「环境不可用」与「执行异常」。
 *
 * 本模块只做**结构化分类**，不改错误文案：供应商余额、配额、凭据、未配置的 Provider
 * 都属于环境类；其余（内容安全、序列化、未知异常）归执行异常。
 */
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract';

/** 环境类失败指纹（供应商侧不可用，不是本次调用逻辑错误） */
const ENV_FAILURE_PATTERN =
  /(402|insufficient|quota|balance|api[\s_-]?key|unauthorized|not configured|provider not found|余额|配额|未配置)/i;

export function classifyImageGenerationFailure(
  message: string
): ToolFailureKind {
  return ENV_FAILURE_PATTERN.test(message) ? 'env_unavailable' : 'tool_error';
}
