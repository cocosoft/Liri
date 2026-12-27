/**
 * GitHub #486：MCP memory_list 参数解析、过滤/分页 payload 与格式化。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildMemoryListPayload,
  formatMemoryListText,
  parseMemoryListArgs,
  type MemoryListInput,
} from '../../src/entrypoints/mcp-memory';

function mem(
  id: string,
  type: string,
  tags: string[],
  updatedAt: string,
  overrides: Partial<MemoryListInput['metadata']> = {}
): MemoryListInput {
  return {
    id,
    updatedAt: new Date(updatedAt),
    metadata: {
      name: id,
      type,
      tags,
      description: `${id} desc`,
      ...overrides,
    },
  };
}

describe('MCP memory_list（#486）', () => {
  it('parseMemoryListArgs 默认值与 clamp', () => {
    expect(parseMemoryListArgs({})).toEqual({ limit: 20, offset: 0 });
    expect(
      parseMemoryListArgs({
        limit: 1000,
        offset: -5,
        type: ' decision ',
        tag: ' a ',
      })
    ).toEqual({ limit: 100, offset: 0, type: 'decision', tag: 'a' });
    expect(parseMemoryListArgs({ limit: 0, offset: 2.9 })).toEqual({
      limit: 1,
      offset: 2,
    });
  });

  it('buildMemoryListPayload 过滤过期/弃用与 type/tag，排序分页', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const payload = buildMemoryListPayload(
      [
        mem('old', 'decision', ['x'], '2026-01-01T00:00:00.000Z'),
        mem('new', 'decision', ['x'], '2026-05-01T00:00:00.000Z'),
        mem('other', 'user_fact', ['x'], '2026-05-02T00:00:00.000Z'),
        mem('deprecated', 'decision', ['x'], '2026-05-03T00:00:00.000Z', {
          deprecatedBy: 'new',
        }),
        mem('expired', 'decision', ['x'], '2026-05-04T00:00:00.000Z', {
          expiresAt: '2026-01-01T00:00:00.000Z',
        }),
      ],
      { limit: 1, offset: 1, type: 'decision', tag: 'x' },
      now
    );

    expect(payload.success).toBe(true);
    expect(payload.total).toBe(2);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].id).toBe('old');
    expect(payload.items[0].tags).toEqual(['x']);
    expect(JSON.parse(formatMemoryListText(payload)).total).toBe(2);
  });
});
