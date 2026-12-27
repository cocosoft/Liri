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
 * 模型创建/更新 API 请求校验（Issue #922）。
 *
 * 纯函数校验 `POST /v1/models` 与 `PUT /v1/models/:id` 请求体，
 * 避免空 modelId/负价格/非法类型进入 model_registry。
 */
export type ModelBillingMode =
  | 'token'
  | 'per_request'
  | 'token_and_per_request';

export interface ModelTimeBasedPrice {
  start: string;
  end: string;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
}

export interface ModelMutationCommonFields {
  displayName?: string;
  providerId?: string;
  capabilities?: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
  maxPixels?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  billingMode?: ModelBillingMode;
  pricePerRequest?: number;
  timeBasedPricing?: ModelTimeBasedPrice[];
}

export interface ModelCreatePayload extends ModelMutationCommonFields {
  modelId: string;
  isCustom?: boolean;
}

export interface ModelUpdatePayload extends ModelMutationCommonFields {
  pricingSource?: string;
}

type ValidationResult<T> =
  | { ok: true; payload: T }
  | { ok: false; message: string };

const BILLING_MODES: readonly string[] = [
  'token',
  'per_request',
  'token_and_per_request',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function fail<T = never>(message: string): ValidationResult<T> {
  return { ok: false, message };
}

function validateMetaFields(
  value: Record<string, unknown>,
  payload: ModelMutationCommonFields
): string | null {
  if (value.displayName !== undefined) {
    if (typeof value.displayName !== 'string') {
      return 'displayName 必须为字符串';
    }
    payload.displayName = value.displayName;
  }
  if (value.providerId !== undefined) {
    if (typeof value.providerId !== 'string' || !value.providerId.trim()) {
      return 'providerId 必须为非空字符串';
    }
    payload.providerId = value.providerId;
  }
  if (value.capabilities !== undefined) {
    if (
      !Array.isArray(value.capabilities) ||
      !value.capabilities.every((item) => typeof item === 'string')
    ) {
      return 'capabilities 必须为字符串数组';
    }
    payload.capabilities = value.capabilities as string[];
  }
  return null;
}

function validateNumericFields(
  value: Record<string, unknown>,
  payload: ModelMutationCommonFields
): string | null {
  const posIntFields = ['contextWindow', 'maxOutputTokens'] as const;
  for (const key of posIntFields) {
    const field = value[key];
    if (field === undefined) continue;
    if (!isPositiveInteger(field)) {
      return `${key} 必须为正整数`;
    }
    payload[key] = field;
  }
  if (value.maxPixels !== undefined) {
    if (!isNonNegativeInteger(value.maxPixels)) {
      return 'maxPixels 必须为非负整数';
    }
    payload.maxPixels = value.maxPixels;
  }
  const nonNegativeFields = [
    'inputCostPerMillion',
    'outputCostPerMillion',
    'cacheReadCostPerMillion',
    'cacheWriteCostPerMillion',
    'pricePerRequest',
  ] as const;
  for (const key of nonNegativeFields) {
    const field = value[key];
    if (field === undefined) continue;
    if (!isNonNegativeFinite(field)) {
      return `${key} 必须为非负有限数字`;
    }
    (payload as Record<string, unknown>)[key] = field;
  }
  if (value.billingMode !== undefined) {
    if (
      typeof value.billingMode !== 'string' ||
      !BILLING_MODES.includes(value.billingMode)
    ) {
      return 'billingMode 必须为 token|per_request|token_and_per_request';
    }
    payload.billingMode = value.billingMode as ModelBillingMode;
  }
  return null;
}

function validateTimeBasedPricing(
  value: unknown
): ModelTimeBasedPrice[] | string {
  if (!Array.isArray(value)) {
    return 'timeBasedPricing 必须为数组';
  }
  const result: ModelTimeBasedPrice[] = [];
  for (const [index, item] of value.entries()) {
    if (
      !isPlainObject(item) ||
      typeof item.start !== 'string' ||
      typeof item.end !== 'string'
    ) {
      return `timeBasedPricing[${index}] 必须包含 start/end 字符串`;
    }
    const entry: ModelTimeBasedPrice = {
      start: item.start,
      end: item.end,
    };
    const nonNegativeFields = [
      'inputCostPerMillion',
      'outputCostPerMillion',
      'cacheReadCostPerMillion',
      'cacheWriteCostPerMillion',
    ] as const;
    for (const key of nonNegativeFields) {
      const field = item[key];
      if (field === undefined) continue;
      if (!isNonNegativeFinite(field)) {
        return `timeBasedPricing[${index}].${key} 必须为非负有限数字`;
      }
      (entry as unknown as Record<string, unknown>)[key] = field;
    }
    result.push(entry);
  }
  return result;
}

function validateCommonFields(
  value: Record<string, unknown>,
  payload: ModelMutationCommonFields
): string | null {
  const metaError = validateMetaFields(value, payload);
  if (metaError) return metaError;
  const numericError = validateNumericFields(value, payload);
  if (numericError) return numericError;
  if (value.timeBasedPricing !== undefined) {
    const parsed = validateTimeBasedPricing(value.timeBasedPricing);
    if (typeof parsed === 'string') return parsed;
    payload.timeBasedPricing = parsed;
  }
  return null;
}

export function validateCreateModelPayload(
  value: unknown
): ValidationResult<ModelCreatePayload> {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : '';
  if (!modelId) {
    return fail('modelId 必须为非空字符串');
  }
  const payload: ModelCreatePayload = { modelId };
  const commonError = validateCommonFields(value, payload);
  if (commonError) return fail(commonError);
  if (value.isCustom !== undefined) {
    if (typeof value.isCustom !== 'boolean') {
      return fail('isCustom 必须为布尔值');
    }
    payload.isCustom = value.isCustom;
  }
  return { ok: true, payload };
}

export function validateUpdateModelPayload(
  value: unknown
): ValidationResult<ModelUpdatePayload> {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  const payload: ModelUpdatePayload = {};
  const commonError = validateCommonFields(value, payload);
  if (commonError) return fail(commonError);
  if (value.pricingSource !== undefined) {
    if (typeof value.pricingSource !== 'string') {
      return fail('pricingSource 必须为字符串');
    }
    payload.pricingSource = value.pricingSource;
  }
  return { ok: true, payload };
}

export interface BulkImportModelsPayload {
  modelIds: string[];
  providerId?: string;
}

export function validateBulkImportModelsPayload(
  value: unknown
): ValidationResult<BulkImportModelsPayload> {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  if (!Array.isArray(value.modelIds) || value.modelIds.length === 0) {
    return fail('modelIds 必须为非空字符串数组');
  }
  const seen = new Set<string>();
  const modelIds: string[] = [];
  for (const item of value.modelIds) {
    if (typeof item !== 'string') {
      return fail('modelIds 必须为非空字符串数组');
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return fail('modelIds 必须为非空字符串数组');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      modelIds.push(trimmed);
    }
  }
  const payload: BulkImportModelsPayload = { modelIds };
  if (value.providerId !== undefined) {
    if (typeof value.providerId !== 'string' || !value.providerId.trim()) {
      return fail('providerId 必须为非空字符串');
    }
    payload.providerId = value.providerId.trim();
  }
  return { ok: true, payload };
}
