import { describe, test, expect } from 'bun:test';
import { partitionToolCalls } from '@modules/tool/orchestration/Partitioner';
import type { ToolUseBlock } from '@modules/session/types/ToolUseBlock';

function block(name: string, id: string): ToolUseBlock {
  return { type: 'tool_use', id, name, input: {} };
}

describe('ToolCallPartitioner 保持原始调用顺序', () => {
  test('读写交错不重排：read → write → read', () => {
    const blocks = [
      block('file_read', 'r1'),
      block('file_write', 'w1'),
      block('grep', 'r2'),
    ];

    const partitions = partitionToolCalls(blocks);

    expect(partitions.map((p) => p.isConcurrencySafe)).toEqual([
      true,
      false,
      true,
    ]);
    expect(partitions.flatMap((p) => p.blocks.map((b) => b.id))).toEqual([
      'r1',
      'w1',
      'r2',
    ]);
  });

  test('相邻只读工具合并为同一并发分区且顺序不变', () => {
    const blocks = [
      block('file_read', 'r1'),
      block('glob', 'r2'),
      block('grep', 'r3'),
    ];

    const partitions = partitionToolCalls(blocks);

    expect(partitions).toHaveLength(1);
    expect(partitions[0].isConcurrencySafe).toBe(true);
    expect(partitions[0].blocks.map((b) => b.id)).toEqual(['r1', 'r2', 'r3']);
  });

  test('连续串行调用保持顺序且归入串行分区', () => {
    const blocks = [block('file_write', 'w1'), block('bash', 'w2')];

    const partitions = partitionToolCalls(blocks);

    expect(partitions).toHaveLength(1);
    expect(partitions[0].isConcurrencySafe).toBe(false);
    expect(partitions[0].blocks.map((b) => b.id)).toEqual(['w1', 'w2']);
  });
});
