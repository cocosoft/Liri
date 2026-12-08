// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R5（2026-12-08）：结论-证据绑定的轻量自检。
 *
 * 真机 `session_mxene16h360a2fef4b`：实跑后仍有"三套版本号并存"等失实表述。
 * 触发条件刻意收窄：长终稿 + 已做实质取证 + 无任何可追溯依据；短回答/纯问答不打扰。
 */
import { describe, expect, it } from 'bun:test';
import {
  EVIDENCE_MIN_TEXT_CHARS,
  EVIDENCE_MIN_TOOL_CALLS,
  needsEvidenceBinding,
} from '../../src/chat/evidenceBinding.js';

const longClaim = '结论：当前不具备面向陌生用户发布的条件。'.repeat(20);

describe('needsEvidenceBinding（R5）', () => {
  it('长终稿 + 已取证 + 无依据 ⇒ 需要回喂', () => {
    expect(
      needsEvidenceBinding({
        text: longClaim,
        completedToolCalls: EVIDENCE_MIN_TOOL_CALLS,
      })
    ).toBe(true);
  });

  it('带文件路径:行号 / 命令 / 未验证标注 ⇒ 视为已绑定', () => {
    for (const anchor of [
      '证据：app/src/chat/ReActToolLoop.ts:796 的 act()。',
      '依据：`bun test tests/chat` 输出 0 fail。',
      '这一项尚未验证，标注为【未验证】。',
    ]) {
      expect(
        needsEvidenceBinding({
          text: longClaim + anchor,
          completedToolCalls: EVIDENCE_MIN_TOOL_CALLS,
        })
      ).toBe(false);
    }
  });

  it('短回答 / 取证不足 / 空文本 ⇒ 不打扰', () => {
    expect(
      needsEvidenceBinding({ text: '不支持。', completedToolCalls: 20 })
    ).toBe(false);
    expect(
      needsEvidenceBinding({
        text: longClaim,
        completedToolCalls: EVIDENCE_MIN_TOOL_CALLS - 1,
      })
    ).toBe(false);
    expect(
      needsEvidenceBinding({
        text: ' '.repeat(EVIDENCE_MIN_TEXT_CHARS),
        completedToolCalls: 20,
      })
    ).toBe(false);
  });
});
