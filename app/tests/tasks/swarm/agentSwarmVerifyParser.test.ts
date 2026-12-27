/**
 * AgentSwarm verifier 多 JSON 输出解析回归（issue #701）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentSwarm } from '../../../src/tasks/swarm/AgentSwarm';

function makeExecutor(verifyText: string) {
  return async ({ userPrompt }: { userPrompt: string }) => {
    if (userPrompt.includes('你的子任务')) {
      return { output: 'draft', ok: true, timedOut: false, tokens: 1 };
    }
    if (userPrompt.includes('worker 输出')) {
      return { output: verifyText, ok: true, timedOut: false, tokens: 1 };
    }
    return { output: 'synth', ok: true, timedOut: false, tokens: 1 };
  };
}

describe('AgentSwarm verifier 多 JSON 解析（issue #701）', () => {
  test('说明文字含示例对象 + 最终结论对象 ⇒ 解析出最终 pass:true', async () => {
    const verifyText =
      '说明：{"示例":1}\n结论：{"pass":true,"feedback":"通过"}';
    const result = await new AgentSwarm().run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor: makeExecutor(verifyText),
      enableVerify: true,
      enableVerifyRetry: false,
      enableSynthesize: false,
    });

    expect(result.workers[0]?.verify).toBe('passed');
    expect(result.workers[0]?.feedback).toBe('通过');
    expect(result.allPassed).toBe(true);
  });

  test('结论前后混有其它 JSON 对象 ⇒ 解析出最终 pass:false 与原因', async () => {
    const verifyText =
      '{"debug":1}\n{"pass":false,"feedback":"缺少结论"}\n补充：{"x":2}';
    const result = await new AgentSwarm().run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor: makeExecutor(verifyText),
      enableVerify: true,
      enableVerifyRetry: false,
      enableSynthesize: false,
    });

    expect(result.workers[0]?.verify).toBe('failed');
    expect(result.workers[0]?.feedback).toBe('缺少结论');
    expect(result.allPassed).toBe(false);
  });
});
