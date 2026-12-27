/**
 * 技能市场 HTTP 处理器回归（#110）
 *
 * 锁住：百分号编码的 skillId 解码、适配器失败不再返回成功、启停不存在技能返回 404。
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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type http from 'node:http';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const DECODED_ID = 'github:owner/repo';
const ENCODED_ID = 'github%3Aowner%2Frepo';

let root: string;
let calls: {
  detail: string[];
  install: string[];
  uninstall: string[];
  update: string[];
  enable: string[];
  disable: string[];
};
let outcomes: {
  install: unknown;
  uninstall: boolean;
  update: unknown;
  installed: boolean;
  remoteDetail: unknown;
};

function makeAdapter() {
  const find = (id: string) =>
    outcomes.installed && id === DECODED_ID
      ? {
          id: DECODED_ID,
          name: 'repo-skill',
          version: '1.0.0',
          description: 'repo skill',
          author: 'tester',
        }
      : null;
  return {
    initialize: async () => {},
    getInstalledSkills: async () => [],
    searchSkills: async () => [],
    getSearchEngine: () => ({
      searchRemote: async () => [],
      getSourceNames: () => [],
      addCustomSource: () => {},
      removeCustomSource: () => {},
    }),
    getSkillDetail: async (id: string) => {
      calls.detail.push(id);
      return find(id);
    },
    getRemoteSkillDetail: async (id: string) => {
      calls.detail.push(id);
      return outcomes.remoteDetail;
    },
    getRemoteVersion: async () => null,
    getSkillRegistry: () => ({ get: () => undefined }),
    installSkill: async (id: string) => {
      calls.install.push(id);
      return outcomes.install;
    },
    uninstallSkill: async (id: string) => {
      calls.uninstall.push(id);
      return outcomes.uninstall;
    },
    updateSkill: async (id: string) => {
      calls.update.push(id);
      return outcomes.update;
    },
    setPinnedVersion: async () => true,
    enableSkill: async (id: string) => {
      calls.enable.push(id);
    },
    disableSkill: async (id: string) => {
      calls.disable.push(id);
    },
    getLocalStore: () => ({
      getSkill: async (id: string) => find(id),
    }),
  };
}

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI');
const adapter = makeAdapter();

afterAll(() => {
  getCoreAPISpy.mockRestore();
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-skill-marketplace-'));
  setUserDataDirOverride(root);
  calls = {
    detail: [],
    install: [],
    uninstall: [],
    update: [],
    enable: [],
    disable: [],
  };
  outcomes = {
    install: null,
    uninstall: false,
    update: null,
    installed: true,
    remoteDetail: null,
  };
  getCoreAPISpy.mockReturnValue({
    getClawHubSkillAdapter: async () => adapter,
    validateSkillId: async () => null,
    getSkillsOpsPort: async () => ({ reloadUserSkills: async () => {} }),
  } as never);
});
afterEach(() => {
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

// 动态导入：确保 spy 生效后再解析 handler
const {
  handleGetSkillDetail,
  handleInstallSkill,
  handleUninstallSkill,
  handleUpdateSkill,
  handleToggleSkill,
  handleEnableSkill,
} = await import('../../src/infrastructure/http/handlers/skills-handlers');

function makeReq(method: string, body?: unknown): http.IncomingMessage {
  const bodyJson = body === undefined ? '' : JSON.stringify(body);
  return {
    method,
    url: '/',
    headers: {},
    on(event: string, cb: (chunk?: unknown) => void) {
      if (event === 'data' && bodyJson) cb(Buffer.from(bodyJson));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string | Buffer) => {
      text += chunk?.toString() ?? '';
      return res;
    },
    setHeader: () => res,
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    }),
  };
}

describe('技能市场 handler 回归（#110）', () => {
  test('详情按解码后的 skillId 命中仓库形态技能', async () => {
    const { res, read } = makeRes();
    await handleGetSkillDetail(makeReq('GET'), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(calls.detail).toEqual([DECODED_ID]);
    expect(read().body.skill).toEqual(
      expect.objectContaining({ id: DECODED_ID })
    );
  });

  test('本地未安装时回退远程详情并保留 readme/权限/依赖', async () => {
    outcomes.installed = false;
    outcomes.remoteDetail = {
      id: DECODED_ID,
      name: 'repo-skill',
      version: '1.2.0',
      description: 'remote detail',
      author: 'tester',
      readme: '# Remote README',
      permissions: ['network'],
      dependencies: ['dep-a'],
      manifestVersion: '1.0',
    };
    const { res, read } = makeRes();
    await handleGetSkillDetail(makeReq('GET'), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(read().body.skill).toEqual(
      expect.objectContaining({
        id: DECODED_ID,
        readme: '# Remote README',
        permissions: ['network'],
        dependencies: ['dep-a'],
      })
    );
  });

  test('本地与远程都不存在返回 404', async () => {
    outcomes.installed = false;
    outcomes.remoteDetail = null;
    const { res, read } = makeRes();
    await handleGetSkillDetail(makeReq('GET'), res, ENCODED_ID);
    expect(read().status).toBe(404);
  });

  test('非法百分号编码返回 400', async () => {
    const { res, read } = makeRes();
    await handleGetSkillDetail(makeReq('GET'), res, '%E0%A4%A');
    expect(read().status).toBe(400);
    expect(read().body.error).toEqual(
      expect.objectContaining({ code: 'invalid_skill_id' })
    );
  });

  test('安装适配器返回空 ⇒ 409，不返回 success=true', async () => {
    const { res, read } = makeRes();
    await handleInstallSkill(makeReq('POST', { skillId: 'broken-skill' }), res);
    const result = read();
    expect(result.status).toBe(409);
    expect(result.body.success).not.toBe(true);
    expect(result.body.error).toEqual(
      expect.objectContaining({ code: 'SKILL_INSTALL_FAILED' })
    );
  });

  test('卸载失败返回 409 且使用解码后的 skillId', async () => {
    const { res, read } = makeRes();
    await handleUninstallSkill(makeReq('POST'), res, ENCODED_ID);
    expect(calls.uninstall).toEqual([DECODED_ID]);
    expect(read().status).toBe(409);
    expect(read().body.success).not.toBe(true);
  });

  test('卸载未安装技能返回 404', async () => {
    outcomes.installed = false;
    const { res, read } = makeRes();
    await handleUninstallSkill(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(404);
    expect(calls.uninstall).toEqual([]);
  });

  test('更新失败返回 409，未安装返回 404', async () => {
    outcomes.update = null;
    let { res, read } = makeRes();
    await handleUpdateSkill(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(409);
    expect(calls.update).toEqual([DECODED_ID]);

    outcomes.installed = false;
    ({ res, read } = makeRes());
    await handleUpdateSkill(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(404);
  });

  test('启停不存在技能返回 404（不再假成功）', async () => {
    outcomes.installed = false;
    const { res, read } = makeRes();
    await handleToggleSkill(
      makeReq('POST', { enabled: false }),
      res,
      ENCODED_ID
    );
    expect(read().status).toBe(404);
    expect(calls.disable).toEqual([]);
  });

  test('启用编码技能 ID 时传解码后的 id 给适配器', async () => {
    const { res, read } = makeRes();
    await handleEnableSkill(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(calls.enable).toEqual([DECODED_ID]);
  });
});
