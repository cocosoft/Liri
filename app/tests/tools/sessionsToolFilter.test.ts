import { describe, expect, it } from 'bun:test';
import {
  filterAgentSessions,
  validateSessionSendTarget,
  type AgentSessionLike,
} from '../../../packages/tool-session/src/tool-session/SessionsTool/sessionListFilter';
import { SessionsTool } from '../../../packages/tool-session/src/tool-session/SessionsTool/SessionsTool';

interface ToolSession extends AgentSessionLike {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: string;
  metadata: Record<string, unknown>;
}

function session(
  id: string,
  extra: Partial<ToolSession> = {}
): ToolSession {
  return {
    id,
    title: `title-${id}`,
    createdAt: 1,
    updatedAt: 2,
    status: 'idle',
    metadata: {},
    ...extra,
  };
}

const sessions: ToolSession[] = [
  session('s-1', { metadata: { workspaceId: 'ws-a' } }),
  session('s-2', { metadata: { workspaceId: 'ws-b' } }),
  session('s-3', { metadata: { archivedAt: '2026-12-25T00:00:00.000Z' } }),
  session('s-4', { metadata: { workspacePath: '/proj/a' } }),
];

describe('Agent 会话列表过滤与分页', () => {
  it('默认排除归档；includeArchived 纳入；workspace 过滤', () => {
    expect(filterAgentSessions(sessions).items.map((s) => s.id)).toEqual([
      's-1',
      's-2',
      's-4',
    ]);
    expect(
      filterAgentSessions(sessions, { includeArchived: true }).items.map(
        (s) => s.id
      )
    ).toEqual(['s-1', 's-2', 's-3', 's-4']);
    expect(
      filterAgentSessions(sessions, { workspaceId: 'ws-b' }).items.map(
        (s) => s.id
      )
    ).toEqual(['s-2']);
    expect(
      filterAgentSessions(sessions, { workspaceId: '/proj/a' }).items.map(
        (s) => s.id
      )
    ).toEqual(['s-4']);
  });

  it('limit/offset 分页与 total/truncated；默认 20 最大 100', () => {
    const many = Array.from({ length: 25 }, (_, i) => session(`s-${i}`));
    const first = filterAgentSessions(many);
    expect(first.items).toHaveLength(20);
    expect(first.total).toBe(25);
    expect(first.truncated).toBe(true);
    const tail = filterAgentSessions(many, { limit: 1000, offset: 20 });
    expect(tail.items.map((s) => s.id)).toEqual([
      's-20',
      's-21',
      's-22',
      's-23',
      's-24',
    ]);
    expect(tail.total).toBe(25);
    expect(tail.truncated).toBe(false);
    expect(
      filterAgentSessions(many, { limit: 0, offset: -5 }).items
    ).toHaveLength(20);
  });
});

describe('SessionsTool 列表与发送防护', () => {
  it('list 默认排除归档 + 分页并输出 total/truncated', async () => {
    const gateway = {
      initialize: async () => {},
      listSessions: async () => sessions,
      getSession: async () => null,
      sendMessage: async () => {},
    };
    const tool = new SessionsTool(gateway as never);
    const res = await tool.execute(
      { action: 'list', limit: 2, offset: 0 } as never,
      {} as never
    );
    expect(res.success).toBe(true);
    const data = res.data as {
      sessions: Array<{ sessionId: string }>;
      total: number;
      truncated?: boolean;
    };
    expect(data.sessions.map((s) => s.sessionId)).toEqual(['s-1', 's-2']);
    expect(data.total).toBe(3);
    expect(data.truncated).toBe(true);

    const archived = await tool.execute(
      { action: 'list', includeArchived: true } as never,
      {} as never
    );
    expect(
      (archived.data as { total: number }).total
    ).toBe(4);
  });

  it('send 到归档目标明确失败且不落消息；正常目标发送成功', async () => {
    const sent: string[] = [];
    const gateway = {
      initialize: async () => {},
      listSessions: async () => sessions,
      getSession: async (id: string) =>
        sessions.find((s) => s.id === id) ?? null,
      sendMessage: async (id: string) => {
        sent.push(id);
      },
    };
    const tool = new SessionsTool(gateway as never);
    const archived = await tool.execute(
      { action: 'send', sessionId: 's-3', message: 'hello' } as never,
      {} as never
    );
    expect(archived.success).toBe(false);
    expect(sent).toEqual([]);

    const ok = await tool.execute(
      { action: 'send', sessionId: 's-1', message: 'hello' } as never,
      {} as never
    );
    expect(ok.success).toBe(true);
    expect(sent).toEqual(['s-1']);
  });

  it('validateSessionSendTarget 对归档目标返回 archived', () => {
    expect(validateSessionSendTarget(sessions[2])).toEqual({
      ok: false,
      reason: 'archived',
    });
    expect(validateSessionSendTarget(sessions[0])).toEqual({ ok: true });
  });
});
