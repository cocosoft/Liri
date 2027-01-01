/**
 * #2834：项目 worktrees 端点的 sandboxPath 租户边界校验。
 */
import { Readable } from 'stream';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import {
  handleHandoffProjectWorktree,
  handleListProjectWorktrees,
  handleRemoveProjectWorktree,
  handleRunProjectWorktreeAction,
} from '../../src/infrastructure/http/handlers/project-worktrees-handler';

const roots: string[] = [];
let projectStub: { id: string; sandboxPath: string } | null = null;
let worktreeCalls = 0;

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({ get: () => projectStub }),
    projectWorktrees: async () => {
      worktreeCalls++;
      return { worktrees: [], isGitRepo: true };
    },
    projectWorktreeHandoff: async () => {
      worktreeCalls++;
      return { ok: true, message: 'ok' };
    },
    projectWorktreeRemove: async () => {
      worktreeCalls++;
      return { ok: true, message: 'ok' };
    },
    projectWorktreeAction: async () => {
      worktreeCalls++;
      return { ok: true, ran: true, message: 'ok' };
    },
  }),
  listSessions: async () => {
    worktreeCalls++;
    return [];
  },
} as never);

afterEach(() => {
  projectStub = null;
  worktreeCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'liri-project-worktrees-scope-'));
  roots.push(root);
  return root;
}

function makeReq(body?: string): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method: 'GET',
    url: '/',
    headers: {},
  }) as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

describe('项目 worktrees —— sandboxPath 租户边界（#2834）', () => {
  test('已认证身份访问租户根外 sandbox：list/handoff/remove/action 均 403 且不调用 worktree 操作', async () => {
    const dataRoot = makeRoot();
    const outside = makeRoot();
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const root = resolveScopedWorkspaceRoot(principal);
      mkdirSync(root, { recursive: true });
      projectStub = { id: 'proj_x', sandboxPath: outside };
      const payload = JSON.stringify({
        path: join(outside, 'wt'),
        action: 'test',
      });

      const list = makeRes();
      await runWithPrincipal(principal, () =>
        handleListProjectWorktrees(makeReq(), list.res, 'proj_x')
      );
      expect(list.read().status).toBe(403);

      const handoff = makeRes();
      await runWithPrincipal(principal, () =>
        handleHandoffProjectWorktree(makeReq(payload), handoff.res, 'proj_x')
      );
      expect(handoff.read().status).toBe(403);

      const remove = makeRes();
      await runWithPrincipal(principal, () =>
        handleRemoveProjectWorktree(makeReq(payload), remove.res, 'proj_x')
      );
      expect(remove.read().status).toBe(403);

      const action = makeRes();
      await runWithPrincipal(principal, () =>
        handleRunProjectWorktreeAction(makeReq(payload), action.res, 'proj_x')
      );
      expect(action.read().status).toBe(403);

      expect(worktreeCalls).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });

  test('已认证身份访问租户根内 sandbox：list 正常放行', async () => {
    const dataRoot = makeRoot();
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const root = resolveScopedWorkspaceRoot(principal);
      const inside = join(root, 'proj_x');
      mkdirSync(inside, { recursive: true });
      projectStub = { id: 'proj_x', sandboxPath: inside };

      const call = makeRes();
      await runWithPrincipal(principal, () =>
        handleListProjectWorktrees(makeReq(), call.res, 'proj_x')
      );
      expect(call.read().status).toBe(200);
      expect(worktreeCalls).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });
});
