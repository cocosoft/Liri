/**
 * VerifierAgent 配置校验与 undefined 结果序列化回归
 * （issue #2464 / #2406）。
 */
import { describe, expect, it } from 'bun:test';
import { VerifierAgent } from '@modules/query/VerifierAgent.js';
import type { VerificationInput } from '@modules/query/VerifierAgent.js';

const signal = new AbortController().signal;
const baseInput: VerificationInput = {
  messages: [{ role: 'user', content: 'do it' }],
  toolResults: [{ toolName: 'file_read', toolCallId: 't1', result: 'ok' }],
  turnCount: 1,
  sessionId: 's_verifier_config',
};

describe('VerifierAgent 配置校验（issue #2464）', () => {
  it('构造/config 非法数值与 failClosed 类型 fail-loud', () => {
    const badConfigs: Array<Record<string, unknown>> = [
      { maxCycles: Number.NaN },
      { maxCycles: Infinity },
      { maxCycles: 0 },
      { maxCycles: -1 },
      { maxCycles: 1.5 },
      { timeoutMs: Number.NaN },
      { timeoutMs: -1 },
      { timeoutMs: 1.5 },
      { confidenceThreshold: Number.NaN },
      { confidenceThreshold: -0.1 },
      { confidenceThreshold: 1.1 },
      { failClosed: 'yes' },
    ];
    for (const cfg of badConfigs) {
      expect(() => new VerifierAgent(cfg as never)).toThrow(RangeError);
    }

    const agent = new VerifierAgent({
      maxCycles: 2,
      timeoutMs: 1000,
      confidenceThreshold: 0.5,
    });
    expect(() => agent.configure({ maxCycles: Number.NaN })).toThrow(
      RangeError
    );
    expect(() => agent.configure({ timeoutMs: 0 })).toThrow(RangeError);
    expect(() => agent.configure({ confidenceThreshold: 2 })).toThrow(
      RangeError
    );
    expect(() => agent.configure({ failClosed: 1 as never })).toThrow(
      RangeError
    );
    expect(() => agent.configure({ maxCycles: 4 })).not.toThrow();
  });

  it('tool result 为 undefined 时构建提示词不抛错，正常调用模型', async () => {
    let called = false;
    const agent = new VerifierAgent({ failClosed: true });
    agent.setCallModel(async function* () {
      called = true;
      yield {
        content: '{"verdict":"APPROVE","confidence":0.9,"feedback":"ok"}',
      };
    });
    const r = await agent.verify(
      {
        ...baseInput,
        toolResults: [
          { toolName: 'file_read', toolCallId: 't1', result: undefined },
        ],
      },
      signal
    );
    expect(called).toBe(true);
    expect(r.verdict).toBe('APPROVE');
  });
});
