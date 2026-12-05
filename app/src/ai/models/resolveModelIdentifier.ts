// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * resolveModelIdentifier — 模型标识（DB UUID / model_id 名称）→ 模型名 的单一解析实现。
 *
 * 背景（2026-12-06，真机 `session_mxaxhbevc6e723c708`）：会话 `metadata.model` 存的是
 * `model_registry.id`（UUID）。审批续跑此前直接用**全局** LLM 客户端、未解析会话模型，
 * 导致 DeepSeek 模型被绑定到 Google Gemini 供应商（5 分钟超时 + `Gemini stream error`）。
 * 续跑改为"按会话模型取客户端"后，需要一个**严格**的 UUID→modelId 解析：
 * UUID 查无记录时返回 `resolved=false`，由调用方 fail-closed（不得静默回落到默认供应商）。
 *
 * 语义：
 * - 空输入 ⇒ `{ resolved: true }`（无模型可用，调用方保持既有"当前客户端"行为）；
 * - 非 UUID ⇒ 原样返回（已是 `model_id` / 供应商 wire 名），`resolved: true`；
 * - UUID 命中 DB ⇒ 返回 `modelId`，`resolved: true`；
 * - UUID 查无记录 / 读库失败 ⇒ `resolved: false`。
 */

import { UUID_RE } from '@openliri/kernel';

export interface ResolvedModelIdentifier {
  /** 解析后的模型名（`model_registry.model_id`）；输入为空或 UUID 未命中 ⇒ undefined */
  model?: string;
  /** 输入是否为 UUID（诊断用） */
  isUuid: boolean;
  /** 是否已解析：非 UUID / 空输入视为已解析；UUID 必须命中 DB 才算已解析 */
  resolved: boolean;
}

export async function resolveModelIdentifier(
  model: string | undefined | null
): Promise<ResolvedModelIdentifier> {
  const raw = model?.trim();
  if (!raw) return { isUuid: false, resolved: true };
  if (!UUID_RE.test(raw)) return { model: raw, isUuid: false, resolved: true };

  try {
    const { modelPricingService } = await import('@modules/ai');
    await modelPricingService.initialize();
    const record = await modelPricingService.getPricingById(raw);
    if (record?.modelId) {
      return { model: record.modelId, isUuid: true, resolved: true };
    }
    return { isUuid: true, resolved: false };
  } catch {
    // @ignore-catch — 读库失败按"未解析"上报，由调用方 fail-closed（不得静默回落）
    return { isUuid: true, resolved: false };
  }
}
