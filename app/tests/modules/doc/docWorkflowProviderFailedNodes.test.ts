/**
 * DocWorkflowProvider failedNodes 可观测回归（issue #2581）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DocWorkflowProvider,
  DOC_PIPELINE_WORKFLOW,
} from '@openliri/office/doc/workflow/DocWorkflowProvider';

describe('DocWorkflowProvider failedNodes（issue #2581）', () => {
  it('配图失败时结果仍完成但 value 暴露 failedNodes 与 partial', async () => {
    const provider = new DocWorkflowProvider();
    const definition = provider
      .listWorkflows()
      .find((w) => w.name === DOC_PIPELINE_WORKFLOW)!;

    const result = await provider.execute(definition, {
      input: { topic: '测试', format: 'docx' },
      llmNodes: [
        {
          id: 's1',
          kind: 'section',
          title: '架构',
          imageHint: '架构图',
        },
      ],
      fillNode: async (node: { placeholder?: string }) =>
        node.placeholder ?? '正文',
      generateImage: async () => {
        throw new Error('生图失败');
      },
      generateDoc: async ({ format }: { format: string }) => ({
        filePath: '/tmp/out.docx',
        format,
      }),
    } as never);

    expect(result.stopReason).toBe('completed');
    const value = result.value as {
      failedNodes?: string[];
      partial?: boolean;
    };
    expect(value.failedNodes?.some((n) => n.startsWith('img:'))).toBe(true);
    expect(value.partial).toBe(true);
  });
});
