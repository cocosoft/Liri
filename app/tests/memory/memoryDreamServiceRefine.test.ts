/**
 * GitHub #89：无效/空精炼输出不得删除原记忆。
 *
 * 拆出纯校验与“先建后删（含落盘校验）”逻辑，用最小内存管理器验证：
 * - 输出项校验（content 非空、tags 归一化、拒绝非对象元素）；
 * - 任一创建失败 / 落盘校验失败 / 替换 ID 与原 ID 重合 ⇒ 保留全部原记忆；
 * - 只有全部替换已持久化，才删除原记忆。
 */
import { describe, expect, it } from 'bun:test';

import {
  applyRefinedMemories,
  extractRefineResult,
  normalizeRefinedItems,
} from '@openliri/infra/memory/consolidation/MemoryDreamService';

describe('normalizeRefinedItems', () => {
  it('接受合法数组，trim 内容并归一化 string/array 标签', () => {
    expect(
      normalizeRefinedItems([
        { content: '  精炼内容  ', tags: ' single ' },
        { content: '另一条', tags: ['a', ' b ', ''] },
        { content: '无标签' },
      ])
    ).toEqual([
      { content: '精炼内容', tags: ['single'] },
      { content: '另一条', tags: ['a', 'b'] },
      { content: '无标签', tags: [] },
    ]);
  });

  it('空数组是合法输入（调用方保留原记忆）', () => {
    expect(normalizeRefinedItems([])).toEqual([]);
  });

  it('拒绝非数组与非对象元素', () => {
    expect(normalizeRefinedItems(null)).toBeNull();
    expect(normalizeRefinedItems('[{"content":"x"}]')).toBeNull();
    expect(normalizeRefinedItems([null])).toBeNull();
    expect(normalizeRefinedItems([42])).toBeNull();
    expect(normalizeRefinedItems([['x']])).toBeNull();
  });

  it('拒绝空内容与非字符串内容', () => {
    expect(normalizeRefinedItems([{ content: '' }])).toBeNull();
    expect(normalizeRefinedItems([{ content: '   ' }])).toBeNull();
    expect(normalizeRefinedItems([{ content: 123 }])).toBeNull();
  });

  it('拒绝非法 tags 形状', () => {
    expect(normalizeRefinedItems([{ content: 'x', tags: 1 }])).toBeNull();
    expect(normalizeRefinedItems([{ content: 'x', tags: {} }])).toBeNull();
    expect(
      normalizeRefinedItems([{ content: 'x', tags: ['a', 1] }])
    ).toBeNull();
  });
});

describe('extractRefineResult', () => {
  it('提取合法 JSON 数组', () => {
    expect(
      extractRefineResult(
        '前缀 [{"content":"a","tags":["t"]},{"content":"b"}] 后缀'
      )
    ).toEqual([
      { content: 'a', tags: ['t'] },
      { content: 'b', tags: [] },
    ]);
  });

  it('数组含非对象元素 ⇒ 视为无效输出', () => {
    expect(extractRefineResult('[{"content":"a"}, null]')).toBeNull();
    expect(extractRefineResult('[{"content":"a"}, 1]')).toBeNull();
    expect(extractRefineResult('[{"content":"   "}]')).toBeNull();
  });
});

describe('applyRefinedMemories', () => {
  function manager(options: {
    createErrorAt?: number;
    persistedIds?: string[];
    idForCreate?: (index: number) => string;
  }) {
    const created: Array<{ content: string; metadata: unknown }> = [];
    const deleted: string[] = [];
    let flushCalls = 0;
    return {
      created,
      deleted,
      get flushCalls() {
        return flushCalls;
      },
      impl: {
        async createMemory(input: {
          content: string;
          metadata: unknown;
        }): Promise<{ id: string }> {
          const index = created.length;
          if (options.createErrorAt === index) {
            throw new Error('create failed');
          }
          created.push(input);
          return {
            id: options.idForCreate?.(index) ?? `new_${index}`,
          };
        },
        async deleteMemory(id: string): Promise<void> {
          deleted.push(id);
        },
        async getAllMemories(): Promise<Array<{ id: string }>> {
          flushCalls++;
          if (options.persistedIds) {
            return options.persistedIds.map((id) => ({ id }));
          }
          return created.map((_, index) => ({
            id: options.idForCreate?.(index) ?? `new_${index}`,
          }));
        },
      },
    };
  }

  const originals = [{ id: 'o1' }, { id: 'o2' }];

  it('全部创建并落盘校验通过后才删除原记忆', async () => {
    const fake = manager({});
    const result = await applyRefinedMemories(fake.impl, {
      type: 'user_fact',
      typeName: '用户身份',
      originals,
      refined: [
        { content: 'new one', tags: ['a'] },
        { content: 'new two', tags: [] },
      ],
    });

    expect(result.applied).toBe(true);
    expect(fake.created.map((item) => item.content)).toEqual([
      'new one',
      'new two',
    ]);
    expect(fake.flushCalls).toBe(1);
    expect(fake.deleted).toEqual(['o1', 'o2']);
  });

  it('任一创建失败 ⇒ 不删除任何原记忆', async () => {
    const fake = manager({ createErrorAt: 1 });
    const result = await applyRefinedMemories(fake.impl, {
      type: 'user_fact',
      typeName: '用户身份',
      originals,
      refined: [
        { content: 'new one', tags: [] },
        { content: 'new two', tags: [] },
      ],
    });

    expect(result.applied).toBe(false);
    expect(fake.created).toHaveLength(1);
    expect(fake.flushCalls).toBe(0);
    expect(fake.deleted).toEqual([]);
  });

  it('落盘后缺少替换 ID ⇒ 不删除任何原记忆', async () => {
    const fake = manager({ persistedIds: ['new_0'] });
    const result = await applyRefinedMemories(fake.impl, {
      type: 'user_fact',
      typeName: '用户身份',
      originals,
      refined: [
        { content: 'new one', tags: [] },
        { content: 'new two', tags: [] },
      ],
    });

    expect(result.applied).toBe(false);
    expect(fake.deleted).toEqual([]);
  });

  it('替换 ID 与原记忆重合（去重返回旧 ID）⇒ 不删除任何原记忆', async () => {
    const fake = manager({
      idForCreate: () => 'o1',
    });
    const result = await applyRefinedMemories(fake.impl, {
      type: 'user_fact',
      typeName: '用户身份',
      originals,
      refined: [{ content: 'same content', tags: [] }],
    });

    expect(result.applied).toBe(false);
    expect(fake.deleted).toEqual([]);
  });

  it('空精炼结果 ⇒ 不创建、不删除', async () => {
    const fake = manager({});
    const result = await applyRefinedMemories(fake.impl, {
      type: 'user_fact',
      typeName: '用户身份',
      originals,
      refined: [],
    });

    expect(result.applied).toBe(false);
    expect(fake.created).toEqual([]);
    expect(fake.deleted).toEqual([]);
  });
});
