/**
 * 从会话 metadata.model 解析本轮应使用的模型名。
 *
 * 会话模型可能是 DB UUID（`model_registry.id`），必须经 `resolveModelIdentifier`
 * 解析成 `model_id` 后才能交给 `getClientForModel`；否则会退回全局默认客户端，
 * 把会话模型发给错误的 Provider（真机 `session_mydnpwea4a1c326f5a`：PDCA 接管轮
 * 未带会话模型 ⇒ 使用全局 Gemini 客户端连续 63s 连接失败）。
 *
 * 解析失败 fail-closed（与审批续跑 `streamResumeSetup` 同口径），不静默回落到默认供应商。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { ChatSession } from '@modules/session/types/session';
import { resolveModelIdentifier } from '../../ai/models/resolveModelIdentifier';

export async function resolveSessionModel(
  session: ChatSession | undefined
): Promise<string | undefined> {
  const raw = (session?.metadata as Record<string, unknown> | undefined)?.model;
  const resolved = await resolveModelIdentifier(
    typeof raw === 'string' ? raw : undefined
  );
  if (resolved.isUuid && !resolved.resolved) {
    throw new AppError(
      '会话模型无法解析（模型记录不存在）。为避免把模型名发给错误的供应商，本次执行已中止；请重新选择模型后重试。',
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.MEDIUM,
      'AI_MODEL_UNRESOLVED'
    );
  }
  return resolved.model;
}
