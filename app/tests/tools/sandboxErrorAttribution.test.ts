// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 沙箱初始化拒绝的结构化识别（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机 `dir | head -3` 被完整性标签自检拒绝，AppError.code = G1A_WIN_INTEGRITY_BLOCKED，
 * 旧 bash 回执把它打印成「退出码」并归 tool_error。本片钉住只认结构化 G1A_* 前缀。
 */
import { describe, expect, it } from 'bun:test';
import { isSandboxInitDeniedError } from '@openliri/tool-runtime/bash/sandboxErrorAttribution';

describe('isSandboxInitDeniedError', () => {
  it('G1A_* 错误码 ⇒ true（不解析文案）', () => {
    expect(
      isSandboxInitDeniedError({ code: 'G1A_WIN_INTEGRITY_BLOCKED' })
    ).toBe(true);
    expect(
      isSandboxInitDeniedError({ code: 'G1A_WIN_SANDBOX_INIT_FAILED' })
    ).toBe(true);
  });

  it('数字退出码 / 其它字符串 / 空值 ⇒ false', () => {
    expect(isSandboxInitDeniedError({ code: 1 })).toBe(false);
    expect(isSandboxInitDeniedError({ code: 'ENOENT' })).toBe(false);
    expect(isSandboxInitDeniedError(new Error('boom'))).toBe(false);
    expect(isSandboxInitDeniedError(null)).toBe(false);
    expect(isSandboxInitDeniedError(undefined)).toBe(false);
  });
});
