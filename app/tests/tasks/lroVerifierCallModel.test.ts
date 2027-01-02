/**
 * #2977：LRO 验证器通道必须是独立、无工具、保留 system/user 结构的调用。
 */
import { describe, expect, it } from 'bun:test';
import { createLroVerifierCallModel } from '../../src/tasks/lro/verifierCallModel.js';
import type { ExecutorFn } from '../../src/tasks/lro/contracts.js';

describe('#2977 LRO 验证器独立调用通道', () => {
  it('保留验证器 system/user 提示词，工具为空并走 verifier 角色', async () => {
    const calls: Array<Parameters<ExecutorFn>[0]> = [];
    const executor: ExecutorFn = async (params) => {
      calls.push(params);
      return { content: '{"verdict":"APPROVE"}' };
    };
    const isolation = {
      workspace: 'C:\\work\\isolated',
    } as unknown as Parameters<ExecutorFn>[0]['isolation'];
    const callModel = createLroVerifierCallModel({ executor, isolation });
    const chunks: string[] = [];
    for await (const chunk of callModel(
      [
        { role: 'system', content: '你是一个严格的代码审查员。只输出 JSON。' },
        { role: 'user', content: '请验证步骤是否达成' },
      ],
      new AbortController().signal
    )) {
      if (chunk.content) chunks.push(chunk.content);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      systemPrompt: '你是一个严格的代码审查员。只输出 JSON。',
      userPrompt: '[user] 请验证步骤是否达成',
      tools: [],
      taskType: 'chat',
      roleId: 'verifier',
    });
    expect(calls[0]?.isolation).toBe(isolation);
    expect(chunks.join('')).toContain('APPROVE');
  });
});
