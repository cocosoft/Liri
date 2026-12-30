/**
 * Agent 目录同名 DB 角色优先于 PDCA/内部角色回归（issue #2602）。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import { handleListAgentCatalog } from '../../src/infrastructure/http/handlers/agent-control-handlers';

function makeRes() {
  let status = 0;
  let body = '';
  const resObj = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      resObj.headersSent = true;
      return resObj;
    },
    end(data?: string) {
      if (data) body += data;
      return resObj;
    },
  };
  return {
    res: resObj as unknown as http.ServerResponse,
    status: () => status,
    json: () => JSON.parse(body) as { entries: Array<Record<string, unknown>> },
  };
}

describe('Agent 目录 DB 角色优先级（issue #2602）', () => {
  it('DB 角色与 PDCA/internal 同 id 时保留 DB 条目', async () => {
    const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
      getToolsPort: async () => ({
        listBuiltinAgentTypes: () => [],
        listPdcaRoles: async () => [
          { roleId: 'planner', name: 'PDCA Planner', phase: 'plan' },
        ],
        listInternalAgentRoles: async () => [
          {
            agentId: 'swarm-verifier',
            name: 'Internal Verifier',
            description: 'internal',
          },
        ],
      }),
      getWorkspaceOpsPort: async () => ({
        getAgentRoleStore: async () => ({
          listAll: async () => [
            {
              agentId: 'planner',
              name: 'DB Planner',
              expertise: ['plan'],
              enabled: true,
              model: 'm1',
              canDelegate: true,
            },
            {
              agentId: 'swarm-verifier',
              name: 'DB Verifier',
              expertise: ['verify'],
              enabled: true,
              canDelegate: true,
            },
          ],
        }),
      }),
    } as never);
    try {
      const captured = makeRes();
      await handleListAgentCatalog(
        { sendError: () => {} } as never,
        {} as never,
        captured.res
      );
      expect(captured.status()).toBe(200);
      const entries = captured.json().entries;
      const planner = entries.find((e) => e.agentId === 'planner')!;
      expect(planner.source).toBe('db');
      expect(planner.kind).toBe('selectable');
      expect(planner.name).toBe('DB Planner');
      expect(planner.canDelegate).toBe(true);
      const verifier = entries.find((e) => e.agentId === 'swarm-verifier')!;
      expect(verifier.source).toBe('db');
      expect(verifier.canDelegate).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
