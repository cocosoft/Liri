/**
 * DocWorkflow.generateImages 缺少 prompt 记入 failedNodes 回归（issue #2517）。
 */
import { describe, expect, it } from 'bun:test';
import { generateImages } from '@openliri/office/doc/workflow/DocWorkflow';
import type { FilledOutline } from '@openliri/office/doc/types/outline';

describe('DocWorkflow.generateImages 缺 prompt（issue #2517）', () => {
  it('占位符存在但节点无对应 prompt 时记入 failedNodes', async () => {
    const filled = {
      format: 'docx',
      title: '测试',
      createdAt: 1,
      filledAt: 1,
      nodes: [{ id: 'n1', kind: 'section', title: '节点' }],
      imageCache: new Map([['img-missing-prompt', '']]),
      failedNodes: [],
    } as unknown as FilledOutline;

    const result = await generateImages(filled, {
      generateImage: async () => 'should-not-be-used.png',
    });

    expect(result.failedNodes).toContain('img:img-missing-prompt');
  });
});
