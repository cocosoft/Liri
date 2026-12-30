/**
 * #2513 回归：/tag 走真实会话标签（session.metadata.tags），/review 不再返回伪造结果。
 */
import { describe, expect, test } from 'bun:test';
import Tag from '../../src/commands/builtin/tag/Tag';
import { reviewCommand } from '../../src/commands/builtin/command-registry';
import type { CommandContext } from '@modules/commands';

interface FakeSession {
  id: string;
  title?: string;
  updatedAt?: number;
  metadata?: Record<string, unknown>;
}

function makeContext(sessions: FakeSession[], sessionId?: string) {
  const persisted: string[] = [];
  const chatManager = {
    getSessions: () => sessions,
    persistSessionMetadata: async (session: FakeSession) => {
      persisted.push(session.id);
    },
  };
  const context = {
    sessionId,
    chatManager,
    onDone: () => undefined,
  } as unknown as CommandContext;
  return { context, persisted };
}

describe('/tag 真实会话标签（#2513）', () => {
  test('list 按真实 session.metadata.tags 汇总，不出现硬编码标签', async () => {
    const sessions: FakeSession[] = [
      { id: 's1', metadata: { tags: ['work', 'bug'] } },
      { id: 's2', metadata: { tags: ['work'] } },
      { id: 's3', metadata: {} },
    ];
    const { context } = makeContext(sessions);
    const result = await Tag.execute('list', context);
    expect(result.success).toBe(true);
    const data = result.data as Array<{ name: string; count: number }>;
    expect(data).toEqual([
      { name: 'work', count: 2 },
      { name: 'bug', count: 1 },
    ]);
    expect(result.message).not.toContain('important');
  });

  test('add/remove 修改当前会话 metadata.tags 并持久化', async () => {
    const sessions: FakeSession[] = [
      { id: 's1', title: '会话一', metadata: { tags: ['old'] } },
    ];
    const { context, persisted } = makeContext(sessions, 's1');

    const added = await Tag.execute('add important', context);
    expect(added.success).toBe(true);
    expect(sessions[0]!.metadata?.tags).toEqual(['old', 'important']);
    expect(persisted).toEqual(['s1']);

    const removed = await Tag.execute('remove old', context);
    expect(removed.success).toBe(true);
    expect(sessions[0]!.metadata?.tags).toEqual(['important']);
    expect(persisted).toEqual(['s1', 's1']);
  });

  test('sessions 按标签过滤真实会话', async () => {
    const sessions: FakeSession[] = [
      {
        id: 's1',
        title: '甲会话',
        updatedAt: Date.UTC(2026, 0, 15),
        metadata: { tags: ['work'] },
      },
      { id: 's2', title: '乙会话', metadata: { tags: ['personal'] } },
    ];
    const { context } = makeContext(sessions);
    const result = await Tag.execute('sessions work', context);
    expect(result.success).toBe(true);
    const data = result.data as {
      tagName: string;
      sessions: Array<{ id: string; name: string }>;
    };
    expect(data.tagName).toBe('work');
    expect(data.sessions).toEqual([
      { id: 's1', name: '甲会话', updatedAt: '2026-01-15' },
    ]);
  });

  test('无 chatManager 或会话不存在时如实报错（不伪造成功）', async () => {
    const noCm = await Tag.execute('add x', {
      sessionId: 's1',
    } as unknown as CommandContext);
    expect(noCm.success).toBe(false);

    const { context } = makeContext([], 'missing-session');
    const missing = await Tag.execute('add x', context);
    expect(missing.success).toBe(false);
  });
});

describe('/review 改为 prompt 命令（#2513）', () => {
  test('命令类型为 prompt，展开后是真实 git diff 评审提示词', async () => {
    expect(reviewCommand.type).toBe('prompt');
    const impl = await reviewCommand.load?.();
    const builder = (
      impl as { getPromptForCommand?: (args: string) => unknown }
    )?.getPromptForCommand;
    expect(typeof builder).toBe('function');
    const prompt = (await builder!('--staged')) as Array<{
      type: string;
      text: string;
    }>;
    expect(prompt[0]?.text).toContain('git diff --staged');
    expect(prompt[0]?.text).not.toContain('Reviewing ');
  });
});
