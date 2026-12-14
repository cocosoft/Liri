/**
 * A3 首个消费方：system-prompt 片段注入（EventBus.waterfall）
 *
 * 无监听器 ⇒ 空片段（组装零变化）；注册 handler 后可追加片段；
 * handler 抛错且 failClosed=false ⇒ 降级为不注入、不失败。
 */
import { describe, expect, it } from 'bun:test';
import { globalEventBus } from '@openliri/kernel';
import {
  resolveSystemPromptFragments,
  SYSTEM_PROMPT_FRAGMENT_EVENT,
  type SystemPromptFragmentChain,
} from '../../src/chat/services/context/systemPromptAssembly';

const CONTEXT = {
  sessionId: 'sess-waterfall-fragment',
  providerId: 'test-provider',
  mode: 'conversation' as const,
};
const MARKER = 'WF_FRAGMENT_MARKER_20261214';

describe('system-prompt:fragment waterfall 消费方（A3）', () => {
  it('无监听器 ⇒ 空片段（不注入）', async () => {
    const fragments = await resolveSystemPromptFragments(CONTEXT);
    expect(fragments).toEqual([]);
  });

  it('注册 handler ⇒ 可改写/追加片段；退订后恢复为空', async () => {
    const sub = globalEventBus.onWaterfall<SystemPromptFragmentChain>(
      SYSTEM_PROMPT_FRAGMENT_EVENT,
      async (chain, next) =>
        next({
          ...chain,
          fragments: [...chain.fragments, `## 扩展片段\n${MARKER}`],
        })
    );
    try {
      const fragments = await resolveSystemPromptFragments(CONTEXT);
      expect(fragments).toHaveLength(1);
      expect(fragments[0]).toContain(MARKER);
    } finally {
      sub.unsubscribe();
    }

    const after = await resolveSystemPromptFragments(CONTEXT);
    expect(after).toEqual([]);
  });

  it('handler 抛错（failClosed=false 默认）⇒ 降级不注入，不抛错', async () => {
    const sub = globalEventBus.onWaterfall<SystemPromptFragmentChain>(
      SYSTEM_PROMPT_FRAGMENT_EVENT,
      () => {
        throw new Error('fragment boom');
      }
    );
    try {
      const fragments = await resolveSystemPromptFragments(CONTEXT);
      expect(fragments).toEqual([]);
    } finally {
      sub.unsubscribe();
    }
  });
});
