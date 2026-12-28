import { describe, expect, it } from 'bun:test';
import { VerifierAgent } from '@modules/query/VerifierAgent.js';
import { evaluateGoalWithVerifierAgent } from '@modules/query/evaluatorSeam.js';

const signal = new AbortController().signal;

function agentReturning(text: string): VerifierAgent {
  const agent = new VerifierAgent({ enabled: true, failClosed: true });
  agent.setCallModel(async function* () {
    yield { content: text };
  });
  return agent;
}

describe('VerifierAgent 薄适配：AlwaysOn 目标自评（#1620）', () => {
  it('APPROVE ⇒ achieved；REJECT 带 feedback ⇒ not_achieved；ESCALATE ⇒ unverified', async () => {
    const approved = await evaluateGoalWithVerifierAgent({
      agent: agentReturning(
        '{"verdict":"APPROVE","confidence":0.9,"feedback":"ok"}'
      ),
      goalSummary: '完成任务',
      evidence: '已完成',
      sessionId: 's-goal',
      turnCount: 1,
      signal,
    });
    expect(approved).toMatchObject({
      verdict: 'achieved',
      source: 'verifier_agent',
      rawVerdict: 'APPROVE',
    });

    const rejected = await evaluateGoalWithVerifierAgent({
      agent: agentReturning(
        '{"verdict":"REJECT","confidence":0.2,"feedback":"缺少验收证据"}'
      ),
      goalSummary: '完成任务',
      evidence: '只做了一半',
      sessionId: 's-goal',
      turnCount: 1,
      signal,
    });
    expect(rejected).toMatchObject({
      verdict: 'not_achieved',
      reason: '缺少验收证据',
      source: 'verifier_agent',
    });

    const escalated = await evaluateGoalWithVerifierAgent({
      agent: agentReturning(
        '{"verdict":"ESCALATE","confidence":0.4,"feedback":"证据不足"}'
      ),
      goalSummary: '完成任务',
      evidence: '不确定',
      sessionId: 's-goal',
      turnCount: 1,
      signal,
    });
    expect(escalated).toMatchObject({
      verdict: 'unverified',
      reason: '证据不足',
      source: 'verifier_agent',
    });
  });

  it('VerifierAgent 解析失败（fail-closed）⇒ unverified', async () => {
    const result = await evaluateGoalWithVerifierAgent({
      agent: agentReturning('不是 JSON'),
      goalSummary: '完成任务',
      evidence: '输出',
      sessionId: 's-goal',
      turnCount: 1,
      signal,
    });
    expect(result.verdict).toBe('unverified');
    expect(result.source).toBe('verifier_agent');
  });
});
