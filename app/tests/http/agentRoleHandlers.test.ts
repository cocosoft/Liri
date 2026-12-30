/**
 * Agent 角色管理 HTTP 契约（issue #137）
 *
 * 使用临时 AgentRoleStore + 桩 CoreAPI，锁住：
 * - 重复 agentId（含大小写/首尾空白归一后重复）返回 409；
 * - 空白 name、非法 expertise/weight/sortOrder/agentId 等返回 400；
 * - 含中文/空格的 agentId 在 handler 层可创建、查询、更新、删除；
 * - 坏 expertise 行不会让 listAll 抛错。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type http from 'http';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { unlinkSync } from 'fs';
import { Database } from '@openliri/infra/external';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import { AgentRoleStore } from '../../src/workspace/AgentRoleStore';

let activeStore: AgentRoleStore;
const createdPaths: string[] = [];

function makeDbPath(): string {
  const path = join(tmpdir(), `agent-role-http-${randomUUID().slice(0, 8)}.db`);
  createdPaths.push(path);
  return path;
}

const coreApiStub = {
  getWorkspaceOpsPort: async () => ({
    getAgentRoleStore: async () => activeStore,
  }),
  getToolsPort: async () => ({
    refreshAvailableSubagentTypeNames: async () => {},
  }),
  getAiOpsPort: async () => ({
    listActiveModels: async () => [],
    deriveModelTypeOf: async () => 'chat',
  }),
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

afterEach(() => {
  activeStore?.close();
  while (createdPaths.length > 0) {
    const path = createdPaths.pop()!;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(path + suffix);
      } catch {
        // @ignore-catch — 临时文件清理失败不影响断言
      }
    }
  }
});

const {
  handleCreateAgentRole,
  handleGetAgentRole,
  handleUpdateAgentRole,
  handleDeleteAgentRole,
} = await import('../../src/infrastructure/http/handlers/agent-role-handlers');

beforeEach(async () => {
  activeStore = new AgentRoleStore(makeDbPath());
  await activeStore.init();
});

function makeReq(body?: unknown): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/v1/agent-roles',
    headers: {},
    body,
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
      return res;
    },
    headersSent: false,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

function makeCtx(raw: string) {
  return {
    readRequestBody: async () => raw,
    sendError: (res: http.ServerResponse, err: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    },
  } as never;
}

async function createRole(body: Record<string, unknown>) {
  const captured = makeRes();
  await handleCreateAgentRole(
    makeCtx(JSON.stringify(body)),
    makeReq(body),
    captured.res
  );
  return {
    status: captured.status(),
    body: JSON.parse(captured.body() || '{}') as Record<string, unknown>,
  };
}

async function getRole(agentId: string) {
  const captured = makeRes();
  await handleGetAgentRole(makeCtx(''), makeReq(), captured.res, agentId);
  return {
    status: captured.status(),
    body: JSON.parse(captured.body() || '{}') as Record<string, unknown>,
  };
}

async function updateRole(agentId: string, body: Record<string, unknown>) {
  const captured = makeRes();
  await handleUpdateAgentRole(
    makeCtx(JSON.stringify(body)),
    makeReq(body),
    captured.res,
    agentId
  );
  return {
    status: captured.status(),
    body: JSON.parse(captured.body() || '{}') as Record<string, unknown>,
  };
}

async function deleteRole(agentId: string) {
  const captured = makeRes();
  await handleDeleteAgentRole(makeCtx(''), makeReq(), captured.res, agentId);
  return {
    status: captured.status(),
    body: JSON.parse(captured.body() || '{}') as Record<string, unknown>,
  };
}

describe('Agent Role handlers（issue #137）', () => {
  test('重复 agentId（大小写/空白归一后）返回 409', async () => {
    const result = await createRole({
      agentId: '  Architect  ',
      name: '重复架构师',
      expertise: [],
    });
    expect(result.status).toBe(409);
    expect((result.body.error as { code?: string })?.code).toBe('conflict');
  });

  test('非法输入返回 400', async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { agentId: 'ok', name: '   ' },
      { agentId: 'ok', name: 'x', expertise: 'not-array' },
      { agentId: 'ok', name: 'x', expertise: ['ok', 1] },
      { agentId: 'ok', name: 'x', weight: '1.5' },
      { agentId: 'ok', name: 'x', sortOrder: 1.5 },
      { agentId: 42, name: 'x' },
    ];
    for (const body of invalidBodies) {
      const result = await createRole(body);
      expect(result.status).toBe(400);
    }
  });

  test('更新非法字段返回 400，且不修改已有角色', async () => {
    const created = await createRole({
      agentId: 'reviewer',
      name: '审查员',
      expertise: ['安全'],
    });
    expect(created.status).toBe(201);

    const badName = await updateRole('reviewer', { name: '   ' });
    expect(badName.status).toBe(400);
    const badExpertise = await updateRole('reviewer', {
      expertise: 'not-array',
    });
    expect(badExpertise.status).toBe(400);

    const loaded = await getRole('reviewer');
    expect(loaded.status).toBe(200);
    expect(loaded.body.name).toBe('审查员');
    expect(loaded.body.expertise).toEqual(['安全']);
  });

  test('含中文/空格的 agentId 可创建、查询、更新、删除', async () => {
    const created = await createRole({
      agentId: '代码 审查',
      name: '代码审查员',
      expertise: ['安全', '规范'],
      weight: 1.5,
      sortOrder: 2,
      icon: '🔍',
      systemPrompt: 'SP',
      enabled: true,
      canDelegate: true,
      allowedTools: ['read_file'],
    });
    expect(created.status).toBe(201);

    const loaded = await getRole('代码 审查');
    expect(loaded.status).toBe(200);
    expect(loaded.body.name).toBe('代码审查员');
    expect(loaded.body.allowedTools).toEqual(['read_file']);

    const updated = await updateRole('代码 审查', {
      name: '代码审查员2',
      enabled: false,
      expertise: ['安全'],
      weight: 2,
    });
    expect(updated.status).toBe(200);

    const afterUpdate = await getRole('代码 审查');
    expect(afterUpdate.body.name).toBe('代码审查员2');
    expect(afterUpdate.body.enabled).toBe(false);
    expect(afterUpdate.body.allowedTools).toEqual(['read_file']);

    const deleted = await deleteRole('代码 审查');
    expect(deleted.status).toBe(200);
    expect((await getRole('代码 审查')).status).toBe(404);
  });

  test('既有模型不可用时，仅修改其他字段不因未变更 model 被拒（issue #715）', async () => {
    const architect = await activeStore.getByAgentId('architect');
    await activeStore.update(architect!.id!, { model: 'old-model' });

    const renamed = await updateRole('architect', {
      name: '新架构师',
      model: 'old-model',
    });
    expect(renamed.status).toBe(200);
    const loaded = await getRole('architect');
    expect(loaded.body.name).toBe('新架构师');
    expect(loaded.body.model).toBe('old-model');

    const rejected = await updateRole('architect', {
      name: '再改',
      model: 'another-unavailable',
    });
    expect(rejected.status).toBe(400);
  });

  test('坏 expertise 行不会让 listAll 抛错', async () => {
    const path = makeDbPath();
    const store = new AgentRoleStore(path);
    await store.init();
    const architect = await store.getByAgentId('architect');
    store.close();

    const db = await new Promise<Database>((resolve, reject) => {
      const opened = new Database(path, (err: Error | null) =>
        err ? reject(err) : resolve(opened)
      );
    });
    await new Promise<void>((resolve, reject) => {
      db.run(
        'UPDATE agent_roles SET expertise = ? WHERE id = ?',
        ['not-json', architect!.id],
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
    db.close();

    const reopened = new AgentRoleStore(path);
    await reopened.init();
    const roles = await reopened.listAll();
    expect(roles.find((r) => r.agentId === 'architect')?.expertise).toEqual([]);
    reopened.close();
  });

  test('更新提交 model:"" 落库为 NULL（issue #2589）', async () => {
    const created = await createRole({
      agentId: 'model-clearing',
      name: '模型清理',
      expertise: [],
    });
    expect(created.status).toBe(201);
    const existing = await activeStore.getByAgentId('model-clearing');
    await activeStore.update(existing!.id!, { model: 'some-model' });

    const updated = await updateRole('model-clearing', { model: '' });
    expect(updated.status).toBe(200);
    const stored = await activeStore.getByAgentId('model-clearing');
    expect(stored?.model).toBeUndefined();
  });

  test('PUT 支持重命名 agentId，并返回更新后的 agentId（issue #2598）', async () => {
    const created = await createRole({
      agentId: 'old-name',
      name: '旧名称',
      expertise: [],
    });
    expect(created.status).toBe(201);

    const updated = await updateRole('old-name', {
      agentId: 'new-name',
      name: '新名称',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.agentId).toBe('new-name');

    expect((await getRole('old-name')).status).toBe(404);
    const renamed = await getRole('new-name');
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('新名称');

    // 未提交 agentId 时保持原 id
    const kept = await updateRole('new-name', { name: '又改名' });
    expect(kept.status).toBe(200);
    expect(kept.body.agentId).toBe('new-name');
    expect((await getRole('new-name')).body.name).toBe('又改名');
  });

  test('PUT 重命名为已存在的 agentId 返回 409（issue #2598）', async () => {
    await createRole({ agentId: 'first-role', name: '一号', expertise: [] });
    await createRole({ agentId: 'second-role', name: '二号', expertise: [] });

    const conflict = await updateRole('second-role', {
      agentId: 'first-role',
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body.error as { code?: string })?.code).toBe('conflict');
    expect((await getRole('second-role')).status).toBe(200);
    expect((await getRole('first-role')).body.name).toBe('一号');
  });
});
