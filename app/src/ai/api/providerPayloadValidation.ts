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
 * Provider 创建/更新 API 请求校验（Issue #1202）。
 *
 * 纯函数校验 `POST /v1/providers` 与 `PUT /v1/providers/:id` 请求体，
 * 避免空 name/baseUrl、非法类型字段进入 ai_providers 或引发 500。
 */
export interface ProviderWritePayload {
  name?: string;
  providerType?: string;
  baseUrl?: string;
  apiKey?: string | null;
  modelsUrl?: string;
  headers?: Record<string, string>;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
  requiresAuth?: boolean;
  category?: string;
  expectedRevision?: number;
}

type ValidationResult<T> =
  | { ok: true; payload: T }
  | { ok: false; message: string };

const STRING_FIELDS = [
  'name',
  'providerType',
  'baseUrl',
  'modelsUrl',
  'notes',
  'icon',
  'iconColor',
  'category',
] as const;

const BOOLEAN_FIELDS = ['isActive', 'requiresAuth'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail<T = never>(message: string): ValidationResult<T> {
  return { ok: false, message };
}

function validateCommonFields(
  value: Record<string, unknown>,
  payload: ProviderWritePayload
): string | null {
  for (const key of STRING_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== 'string') {
      return `${key} 必须为字符串`;
    }
    payload[key] = field;
  }
  for (const key of BOOLEAN_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== 'boolean') {
      return `${key} 必须为布尔值`;
    }
    payload[key] = field;
  }
  if (value.sortIndex !== undefined) {
    if (
      typeof value.sortIndex !== 'number' ||
      !Number.isInteger(value.sortIndex)
    ) {
      return 'sortIndex 必须为整数';
    }
    payload.sortIndex = value.sortIndex;
  }
  if (value.apiKey !== undefined) {
    if (value.apiKey !== null && typeof value.apiKey !== 'string') {
      return 'apiKey 必须为字符串或 null';
    }
    payload.apiKey = value.apiKey as string | null;
  }
  if (value.headers !== undefined) {
    if (
      !isPlainObject(value.headers) ||
      !Object.values(value.headers).every((item) => typeof item === 'string')
    ) {
      return 'headers 必须为字符串键值对象';
    }
    const entries = Object.entries(value.headers as Record<string, string>);
    if (
      entries.length > 100 ||
      entries.some(
        ([key, val]) =>
          !key.trim() ||
          key.length > 200 ||
          !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key) ||
          val.length > 8192 ||
          /[\r\n]/.test(val)
      )
    ) {
      return 'headers 键名或值不合法/超长（最多 100 项，值 8192 字符）';
    }
    payload.headers = value.headers as Record<string, string>;
  }
  return null;
}

export function validateProviderCreatePayload(
  value: unknown
): ValidationResult<ProviderWritePayload> {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  const payload: ProviderWritePayload = {};
  const commonError = validateCommonFields(value, payload);
  if (commonError) return fail(commonError);
  if (payload.apiKey === null) {
    return fail('apiKey 必须为字符串或 null');
  }
  if (typeof value.name !== 'string' || !value.name.trim()) {
    return fail('name 必须为非空字符串');
  }
  if (typeof value.baseUrl !== 'string' || !value.baseUrl.trim()) {
    return fail('baseUrl 必须为非空字符串');
  }
  if (
    value.providerType !== undefined &&
    (typeof value.providerType !== 'string' || !value.providerType.trim())
  ) {
    return fail('providerType 必须为非空字符串');
  }
  payload.name = value.name.trim();
  payload.baseUrl = value.baseUrl.trim();
  if (payload.providerType !== undefined) {
    payload.providerType = payload.providerType.trim();
  }
  return { ok: true, payload };
}

export function validateProviderUpdatePayload(
  value: unknown
): ValidationResult<ProviderWritePayload> {
  if (!isPlainObject(value)) {
    return fail('请求体必须为对象');
  }
  const payload: ProviderWritePayload = {};
  const commonError = validateCommonFields(value, payload);
  if (commonError) return fail(commonError);
  if (payload.name !== undefined) {
    if (!payload.name.trim()) return fail('name 必须为非空字符串');
    payload.name = payload.name.trim();
  }
  if (payload.baseUrl !== undefined) {
    if (!payload.baseUrl.trim()) return fail('baseUrl 必须为非空字符串');
    payload.baseUrl = payload.baseUrl.trim();
  }
  if (payload.providerType !== undefined) {
    if (!payload.providerType.trim()) {
      return fail('providerType 必须为非空字符串');
    }
    payload.providerType = payload.providerType.trim();
  }
  if (value.expectedRevision !== undefined) {
    if (
      typeof value.expectedRevision !== 'number' ||
      !Number.isInteger(value.expectedRevision) ||
      value.expectedRevision < 0
    ) {
      return fail('expectedRevision 必须为非负整数');
    }
    payload.expectedRevision = value.expectedRevision;
  }
  return { ok: true, payload };
}
