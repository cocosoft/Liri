/**
 * P0-3（2026-12-06）：压缩链路合成的 `Continue.` 用户消息不得出现在用户可见历史。
 *
 * 现场（真机 `session_mxa7h10r0a91d1ba17`）：压缩提交后 `messages.jsonl` 里出现两条
 * 同时间戳的 `Continue.` 用户行（`msg-compact-…`），前端渲染成两个凭空的用户气泡。
 *
 * 修复：合成消息带结构化标记；展示接口按标记（存量按投影 id + 固定正文）过滤。
 */
import { describe, expect, test } from 'bun:test';
import type { ChatMessage } from '@modules/ai';
import {
  isSyntheticTrailingUserMessage,
  SYNTHETIC_TRAILING_USER_FLAG,
} from '@shared/constants/syntheticMessages';
import { ensureTrailingUserMessage } from '@modules/context-engine/compaction/toolPairIntegrity';

function msg(role: string, content: string): ChatMessage {
  return { role, content } as ChatMessage;
}

describe('P0-3：ensureTrailingUserMessage 标记合成消息', () => {
  test('以 assistant 结尾时追加带标记的 Continue.，且不重复追加', () => {
    const out = ensureTrailingUserMessage([
      msg('user', '问题'),
      msg('assistant', '回答'),
    ]);
    expect(out).toHaveLength(3);
    const synthetic = out[2] as unknown as Record<string, unknown>;
    expect(synthetic.role).toBe('user');
    expect(synthetic.content).toBe('Continue.');
    expect(
      (synthetic.metadata as Record<string, unknown>)[
        SYNTHETIC_TRAILING_USER_FLAG
      ]
    ).toBe(true);
    // 幂等：尾部已是 user ⇒ 不再追加
    expect(ensureTrailingUserMessage(out)).toHaveLength(3);
  });

  test('以 user 结尾时原样返回', () => {
    const input = [msg('assistant', '回答'), msg('user', '新问题')];
    expect(ensureTrailingUserMessage(input)).toBe(input);
  });
});

describe('P0-3：isSyntheticTrailingUserMessage', () => {
  test('结构化标记命中', () => {
    expect(
      isSyntheticTrailingUserMessage({
        role: 'user',
        content: 'Continue.',
        metadata: { [SYNTHETIC_TRAILING_USER_FLAG]: true },
      })
    ).toBe(true);
  });

  test('存量投影行（msg-compact- 前缀 + Continue.）命中', () => {
    expect(
      isSyntheticTrailingUserMessage({
        role: 'user',
        id: 'msg-compact-1796505990506-o39soa',
        content: 'Continue.',
      })
    ).toBe(true);
  });

  test('用户真实发言「Continue.」不误伤（无合成 id 前缀）', () => {
    expect(
      isSyntheticTrailingUserMessage({
        role: 'user',
        id: 'u-real-1',
        content: 'Continue.',
      })
    ).toBe(false);
  });

  test('snip 边界消息同前缀但正文不同 ⇒ 保留', () => {
    expect(
      isSyntheticTrailingUserMessage({
        role: 'user',
        id: 'msg-compact-1796505990506-abc123',
        content: '【已裁剪 3 轮对话】',
      })
    ).toBe(false);
  });

  test('非 user 消息不命中', () => {
    expect(
      isSyntheticTrailingUserMessage({
        role: 'assistant',
        id: 'msg-compact-1796505990506-abc123',
        content: 'Continue.',
      })
    ).toBe(false);
  });
});
