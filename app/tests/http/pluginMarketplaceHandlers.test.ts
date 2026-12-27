/**
 * 插件市场 HTTP 处理器回归（#111）
 *
 * 锁住：路径参数解码、卸载失败返回非 2xx、配置读取解码。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'node:http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const DECODED_ID = '@scope/pkg';
const ENCODED_ID = '%40scope%2Fpkg';
const calls = {
  stopped: [] as string[],
  removed: [] as string[],
  configs: [] as string[],
  pending: [] as string[],
};
let removedResult = true;
let marketPluginNull = false;
let installShouldFail = false;

const portStub = {
  installPackage: async (packageName: string) => {
    if (installShouldFail) {
      return {
        success: false,
        name: packageName,
        error: 'install boom',
      };
    }
    return {
      success: true,
      name: packageName,
      version: '1.0.0',
      path: `/tmp/${packageName}`,
    };
  },
  loadPlugin: async (_pluginId: string) => {
    throw new Error('manifest missing');
  },
  getMarketPlugin: async (pluginId: string) => {
    if (marketPluginNull) return null;
    return {
      id: pluginId,
      name: 'Scoped Plugin',
      description: 'demo',
      version: '1.0.0',
      author: 'tester',
      tags: [],
      downloads: 0,
      rating: 0,
      updatedAt: '2026-01-01',
    };
  },
  getMarketPluginVersions: async () => [],
  getPluginConfig: async (pluginId: string) => {
    calls.configs.push(pluginId);
    return { pluginId, items: [], values: {} };
  },
  stopAndUnloadPlugin: async (pluginId: string) => {
    calls.stopped.push(pluginId);
  },
  removePackage: async (packageName: string) => {
    calls.removed.push(packageName);
    return removedResult;
  },
  checkPendingSdkTimeouts: async () => {
    calls.pending.push('check');
  },
  retryTimedOutPendingSdkPlugins: async () => {
    calls.pending.push('retry');
  },
  getPendingSdkPlugins: async () => {
    calls.pending.push('get');
    return [];
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getPluginAdminPort: async () => portStub,
} as never);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  calls.stopped = [];
  calls.removed = [];
  calls.configs = [];
  calls.pending = [];
  removedResult = true;
  marketPluginNull = false;
  installShouldFail = false;
});

const {
  handlePluginMarketplaceDetail,
  handlePluginUninstall,
  handlePluginGetConfig,
  handlePluginInstall,
  handlePluginPendingList,
} =
  await import('../../src/infrastructure/http/handlers/plugin-marketplace-handlers');

function makeReq(method = 'GET'): http.IncomingMessage {
  return {
    method,
    url: '/',
    headers: {},
    on(event: string, cb: (chunk?: unknown) => void) {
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

describe('插件市场 handler 回归（#111）', () => {
  test('插件详情按解码后的 pluginId 查询', async () => {
    const { res, read } = makeRes();
    await handlePluginMarketplaceDetail(makeReq(), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(read().body.plugin).toEqual(
      expect.objectContaining({ id: DECODED_ID })
    );
  });

  test('配置读取按解码后的 pluginId 查询，非法编码返回 400', async () => {
    let { res, read } = makeRes();
    await handlePluginGetConfig(makeReq(), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(calls.configs).toEqual([DECODED_ID]);

    ({ res, read } = makeRes());
    await handlePluginGetConfig(makeReq(), res, '%E0%A4%A');
    expect(read().status).toBe(400);
  });

  test('卸载移除失败返回 409，不再 200 + success:false', async () => {
    removedResult = false;
    const { res, read } = makeRes();
    await handlePluginUninstall(makeReq('POST'), res, ENCODED_ID);
    expect(calls.stopped).toEqual([DECODED_ID]);
    expect(calls.removed).toEqual([DECODED_ID]);
    const result = read();
    expect(result.status).toBe(409);
    expect(result.body.success).not.toBe(true);
    expect(result.body.error).toEqual(
      expect.objectContaining({ code: 'PLUGIN_UNINSTALL_FAILED' })
    );
  });

  test('卸载成功返回 200 success=true 且使用解码后的 id', async () => {
    const { res, read } = makeRes();
    await handlePluginUninstall(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(read().body).toEqual(
      expect.objectContaining({ success: true, name: DECODED_ID })
    );
    expect(calls.removed).toEqual([DECODED_ID]);
  });

  test('插件详情不存在返回 404 与 PLUGIN_NOT_FOUND', async () => {
    marketPluginNull = true;
    const { res, read } = makeRes();
    await handlePluginMarketplaceDetail(makeReq(), res, ENCODED_ID);
    const result = read();
    expect(result.status).toBe(404);
    expect(result.body.error).toEqual(
      expect.objectContaining({ code: 'PLUGIN_NOT_FOUND' })
    );
  });

  test('挂起列表刷新按 check→retry→get 顺序恢复超时插件', async () => {
    const { res, read } = makeRes();
    await handlePluginPendingList(makeReq(), res);
    expect(read().status).toBe(200);
    expect(calls.pending).toEqual(['check', 'retry', 'get']);
  });

  test('安装失败返回 409 与 PLUGIN_INSTALL_FAILED', async () => {
    installShouldFail = true;
    const { res, read } = makeRes();
    await handlePluginInstall(makeReq('POST'), res, ENCODED_ID);
    const result = read();
    expect(result.status).toBe(409);
    expect(result.body.error).toEqual(
      expect.objectContaining({ code: 'PLUGIN_INSTALL_FAILED' })
    );
  });

  test('安装成功但加载失败返回 loaded=false 与 loadError', async () => {
    const { res, read } = makeRes();
    await handlePluginInstall(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(200);
    expect(read().body).toEqual(
      expect.objectContaining({
        success: true,
        loaded: false,
        loadError: expect.stringContaining('manifest missing'),
      })
    );
  });
});
