import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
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
 * 文档渲染结构化错误（T-11 Phase A，2026-12-18）
 *
 * 统一错误码 + 可行动 hint；由工具层映射到 `failureKind` 与 `metadata.hint`。
 * 不把 `npm install` 之类端用户无法照做的建议当出路（沿用 T-01~T-12 原则）。
 */
export type DocumentRenderErrorCode =
  | 'RENDER_FILE_NOT_FOUND'
  | 'RENDER_INPUT_TOO_LARGE'
  | 'RENDER_UNSUPPORTED_FORMAT'
  | 'RENDER_BACKEND_UNAVAILABLE'
  | 'RENDER_INVALID_ARGUMENT'
  | 'RENDER_PAGE_RANGE_INVALID'
  | 'RENDER_ENCRYPTED'
  | 'RENDER_CORRUPT'
  | 'RENDER_OUTPUT_TOO_LARGE'
  | 'RENDER_TIMEOUT'
  | 'RENDER_FAILED';

export interface DocumentRenderErrorOptions {
  format?: string;
  hint?: string;
}

export class DocumentRenderError extends AppError {
  override code: DocumentRenderErrorCode;
  readonly format?: string;
  readonly hint?: string;

  constructor(
    code: DocumentRenderErrorCode,
    message: string,
    options: DocumentRenderErrorOptions = {}
  ) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.MEDIUM, code);
    this.name = 'DocumentRenderError';
    this.code = code;
    this.format = options.format;
    this.hint = options.hint;
  }
}
