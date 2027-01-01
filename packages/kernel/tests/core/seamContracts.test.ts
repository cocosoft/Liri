import { describe, expect, it } from 'bun:test';

import { ScopedRegistry } from '../../src/core/capabilitySeam';
import {
  AGENT_SEAM,
  LLM_SEAM,
  SESSION_SEAM,
  SEAM_CAPABILITIES,
  TOOLS_SEAM,
  type AgentSeam,
  type LlmSeam,
  type SessionSeam,
  type ToolSeam,
} from '../../src/core/seamContracts';

describe('K2-0 seam contracts', () => {
  it('exposes stable capability keys', () => {
    expect(SEAM_CAPABILITIES.tools).toBe(TOOLS_SEAM);
    expect(SEAM_CAPABILITIES.llm).toBe(LLM_SEAM);
    expect(SEAM_CAPABILITIES.agent).toBe(AGENT_SEAM);
    expect(SEAM_CAPABILITIES.session).toBe(SESSION_SEAM);
    expect(TOOLS_SEAM.id).toBe('seam.tools');
  });

  it('allows providers to register and be resolved per scope', async () => {
    const registry = new ScopedRegistry<unknown>('root');
    const tools: ToolSeam = {
      list: () => [
        {
          name: 'demo',
          description: 'demo tool',
          readOnly: true,
        },
      ],
      execute: async ({ name }) =>
        name === 'demo'
          ? { status: 'success', data: { ok: true } }
          : { status: 'failure', failureKind: 'invalid_args' },
    };
    const llm: LlmSeam = {
      async *stream() {
        yield { type: 'text', text: 'hi' };
        yield { type: 'done' };
      },
    };
    const session: SessionSeam = {
      append: (_sessionId, event) => ({ ...event, seq: 1, at: 1 }),
      events: () => [],
      project: (_sessionId, projection) => projection.initial,
      subscribe: () => () => {},
    };
    const agent: AgentSeam = {
      async create() {
        return {
          id: 'a1',
          run: async (req) => ({ sessionId: req.sessionId ?? 's1', output: req.input, status: 'completed' }),
          abort: async () => {},
        };
      },
      async resume() {
        return this.create();
      },
      get: () => undefined,
    };
    registry.register(TOOLS_SEAM.id, tools);
    registry.register(LLM_SEAM.id, llm);
    registry.register(SESSION_SEAM.id, session);
    registry.register(AGENT_SEAM.id, agent);

    const resolvedTools = registry.get(TOOLS_SEAM.id) as ToolSeam;
    expect(resolvedTools.list()[0]?.name).toBe('demo');
    expect(await resolvedTools.execute({ name: 'demo', input: {} })).toEqual({
      status: 'success',
      data: { ok: true },
    });
    const chunks: string[] = [];
    for await (const chunk of (registry.get(LLM_SEAM.id) as LlmSeam).stream({
      messages: [],
      model: 'm',
    })) {
      if (chunk.type === 'text') chunks.push(chunk.text);
    }
    expect(chunks).toEqual(['hi']);
    const handle = await (registry.get(AGENT_SEAM.id) as AgentSeam).create();
    expect((await handle.run({ input: 'hello' })).output).toBe('hello');
    const s = registry.get(SESSION_SEAM.id) as SessionSeam;
    expect(s.append('s1', { type: 'turn/start', payload: {} }).seq).toBe(1);
    await registry.dispose();
  });
});
