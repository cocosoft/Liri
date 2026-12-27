// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * media 删除类工具的**发卡前可执行性预检**（B19 P1-D，2026-12-15）。
 *
 * 现场：模型把 `media_delete` 当通用删除工具，传入会话工作区路径 → 权限层发审批卡
 * （提示还写着「本会话可访问根：<工作区>」）→ 用户批准 → 执行期 `resolveSafePath`
 * 拒绝（只允许受管媒体目录）。审批白等 16 分钟。
 *
 * 契约：预检与执行期共用 `resolveSafePath`（单一判定源），越界路径直接返回硬拦截，
 * 权限层据此**不发审批卡 / 不建 inbox 项**（EC-A2）。
 */

import {
  registerApprovalPreview,
  type ApprovalPreviewBlock,
} from '@openliri/tool-runtime/approvalPreviewRegistry';
import { resolveSafePath } from './MediaPathGuard';

/** `media_delete`：单路径越界 ⇒ 预检硬拦截（空/缺参交给执行期报参数错误） */
export function previewMediaDeleteApproval(
  args: Record<string, unknown>
): ApprovalPreviewBlock | null {
  const raw = args['filePath'];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const safe = resolveSafePath(raw);
  if (safe.valid) return null;
  return {
    message: safe.error ?? `路径不在允许的目录范围内: ${raw}`,
    failureKind: 'safety_blocked',
  };
}

/** `media_deleteBatch`：任一路径越界 ⇒ 预检硬拦截（不合法 JSON/空数组交给执行期报错） */
export function previewMediaDeleteBatchApproval(
  args: Record<string, unknown>
): ApprovalPreviewBlock | null {
  const raw = args['filePaths'];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // @ignore-catch — 非法 JSON 由执行期给出参数错误，不发卡的职责不在此
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  for (const item of parsed) {
    // Issue #1417：不跳过空串/非字符串，统一由执行期同一 resolveSafePath 判定
    const safe = resolveSafePath(item as string);
    if (!safe.valid) {
      return {
        message: `Path rejected: ${String(item)} — ${safe.error ?? '路径不在允许的目录范围内'}`,
        failureKind: 'safety_blocked',
      };
    }
  }
  return null;
}

registerApprovalPreview('media_delete', previewMediaDeleteApproval);
registerApprovalPreview('media_deleteBatch', previewMediaDeleteBatchApproval);
