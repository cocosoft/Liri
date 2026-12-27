/**
 * 翻译历史收藏不存在记录返回 404 回归（Issue #1537）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import { handleTranslateStar } from '../../src/ai/api/TranslateAPI';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

describe('handleTranslateStar 错误语义', () => {
  it('记录不存在时返回 404 并保留错误信息', async () => {
    const getSpy = spyOn(TranslateHistoryStore, 'getInstance').mockReturnValue({
      initialize: async () => {},
      toggleStar: async () => {
        throw new AppError(
          '翻译记录不存在或不属于当前用户: missing-id',
          ErrorCategory.VALIDATION,
          ErrorSeverity.LOW,
          'TRANSLATE_HISTORY_NOT_FOUND'
        );
      },
    } as never);
    restoreFns.push(() => getSpy.mockRestore());

    const { res, read } = createRes();
    await handleTranslateStar({} as http.IncomingMessage, res, [
      '',
      'missing-id',
    ] as unknown as RegExpMatchArray);

    expect(read().status).toBe(404);
    const body = JSON.parse(read().body) as {
      error?: { message?: string };
    };
    expect(body.error?.message).toContain('不存在');
  });
});
