// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P2（2026-12-12）：`sendApiError` 是 HTTP 错误载荷的**唯一构造点**。
 *
 * 裁定依据：`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §7-D1 ——
 * 最终形态 `{ error: { code, message, details? } }`（`code` 机器可读、`message` 人读）。
 * 本用例钉住三件事：
 *  1. 4xx / 5xx 产出**同一形态**（不再出现 `type` 自由文本）；
 *  2. `details` 只在传入时出现（不产生 `details: undefined` 这类脏字段）；
 *  3. 5xx **带 `cause`** 才进 `handleError`（4xx 不上报、已上报过的调用方不重复记账）。
 */

import { describe, expect, it } from 'bun:test';
import type http from 'node:http';

import { getErrorStats } from '@openliri/infra/error/handleError';

import { sendApiError } from '../../src/infrastructure/http/handlers/handler-utils';

interface Captured {
  status?: number;
  body?: string;
}

function makeRes(): { res: http.ServerResponse; out: Captured } {
  const out: Captured = {};
  const res = {
    writeHead(status: number): void {
      out.status = status;
    },
    end(body: string): void {
      out.body = body;
    },
  } as unknown as http.ServerResponse;
  return { res, out };
}

describe('sendApiError（P2 单一载荷形态）', () => {
  it('4xx：{ error: { code, message } }', () => {
    const { res, out } = makeRes();
    sendApiError(res, {
      status: 404,
      code: 'session_not_found',
      message: '会话不存在',
    });

    expect(out.status).toBe(404);
    expect(JSON.parse(out.body ?? '')).toEqual({
      error: { code: 'session_not_found', message: '会话不存在' },
    });
  });

  it('5xx：同一形态，且 details 仅在传入时出现', () => {
    const { res, out } = makeRes();
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '内部错误',
      details: { requestId: 'r-1' },
    });

    expect(out.status).toBe(500);
    expect(JSON.parse(out.body ?? '')).toEqual({
      error: {
        code: 'internal_error',
        message: '内部错误',
        details: { requestId: 'r-1' },
      },
    });
  });

  it('4xx 不进 ErrorTracker', () => {
    const before = getErrorStats().total;
    const { res } = makeRes();
    sendApiError(res, {
      status: 400,
      code: 'invalid_input',
      message: '参数无效',
      cause: new Error('不应该被记录'),
    });
    expect(getErrorStats().total).toBe(before);
  });

  it('5xx 且传递 cause 才记一次（同一次请求不重复记账）', () => {
    const before = getErrorStats().total;
    const { res } = makeRes();
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '内部错误',
      cause: new Error('boom'),
    });
    expect(getErrorStats().total).toBe(before + 1);

    const mid = getErrorStats().total;
    // 已在上游 handleError 报过的调用方不传 cause ⇒ 不再重复记录
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '内部错误',
    });
    expect(getErrorStats().total).toBe(mid);
  });
});
