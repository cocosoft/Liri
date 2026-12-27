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
 * app-config API 请求体校验（Issue #1076）。
 *
 * 校验 `PUT /v1/models/app-config/:appType` 的可选字符串字段，
 * 避免非字符串值经强转写入 ai_app_model_configs。
 */
export interface AppConfigPayload {
  model?: string;
  providerId?: string;
  fallbackModel?: string;
  fallbackProviderId?: string;
}

export type AppConfigValidationResult =
  | { ok: true; payload: AppConfigPayload }
  | { ok: false; message: string };

const STRING_FIELDS = [
  'model',
  'providerId',
  'fallbackModel',
  'fallbackProviderId',
] as const;

export function validateAppConfigPayload(
  value: unknown
): AppConfigValidationResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: '请求体必须为对象' };
  }
  const record = value as Record<string, unknown>;
  const payload: AppConfigPayload = {};
  for (const key of STRING_FIELDS) {
    const field = record[key];
    if (field === undefined) continue;
    if (typeof field !== 'string') {
      return { ok: false, message: `${key} 必须为字符串` };
    }
    payload[key] = field;
  }
  return { ok: true, payload };
}
