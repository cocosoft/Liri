// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 定价写入 API 请求校验（Issue #848）。
 *
 * 纯函数校验 `POST /v1/pricing` 的 body，避免空 modelId、负价格/倍率、
 * 错误类型字段进入 model_registry（DB 单一事实来源）。
 */
export interface PricingUpsertPayload {
  modelId: string;
  displayName?: string;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  costMultiplier?: number;
  pricingSource?: string;
  isCustom?: boolean;
}

export type PricingUpsertValidationResult =
  | { ok: true; payload: PricingUpsertPayload }
  | { ok: false; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function fail(message: string): PricingUpsertValidationResult {
  return { ok: false, message };
}

export function validatePricingUpsertPayload(
  value: unknown
): PricingUpsertValidationResult {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : '';
  if (!modelId) {
    return fail('modelId 必须为非空字符串');
  }
  if (!isNonNegativeFinite(value.inputCostPerMillion)) {
    return fail('inputCostPerMillion 必须为非负有限数字');
  }
  if (!isNonNegativeFinite(value.outputCostPerMillion)) {
    return fail('outputCostPerMillion 必须为非负有限数字');
  }

  const payload: PricingUpsertPayload = {
    modelId,
    inputCostPerMillion: value.inputCostPerMillion,
    outputCostPerMillion: value.outputCostPerMillion,
  };

  if (value.displayName !== undefined) {
    if (typeof value.displayName !== 'string') {
      return fail('displayName 必须为字符串');
    }
    payload.displayName = value.displayName;
  }

  if (value.cacheReadCostPerMillion !== undefined) {
    if (!isNonNegativeFinite(value.cacheReadCostPerMillion)) {
      return fail('cacheReadCostPerMillion 必须为非负有限数字');
    }
    payload.cacheReadCostPerMillion = value.cacheReadCostPerMillion;
  }

  if (value.cacheWriteCostPerMillion !== undefined) {
    if (!isNonNegativeFinite(value.cacheWriteCostPerMillion)) {
      return fail('cacheWriteCostPerMillion 必须为非负有限数字');
    }
    payload.cacheWriteCostPerMillion = value.cacheWriteCostPerMillion;
  }

  if (value.costMultiplier !== undefined) {
    if (!isPositiveFinite(value.costMultiplier)) {
      return fail('costMultiplier 必须为正有限数字');
    }
    payload.costMultiplier = value.costMultiplier;
  }

  if (value.pricingSource !== undefined) {
    if (typeof value.pricingSource !== 'string') {
      return fail('pricingSource 必须为字符串');
    }
    payload.pricingSource = value.pricingSource;
  }

  if (value.isCustom !== undefined) {
    if (typeof value.isCustom !== 'boolean') {
      return fail('isCustom 必须为布尔值');
    }
    payload.isCustom = value.isCustom;
  }

  return { ok: true, payload };
}
