// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 守卫：`MCPConnectionManager` 的**诊断口径**与**关闭语义**。
 *
 * 来源：2026-10-08 真实 MCP server e2e 抓出的两个缺陷（见台账）——
 * 1. `getServer()` / `getServers()` 对"已注册、尚未落入 `clientCache`"的服务器**合成 `failed`**
 *    并兜底文案 `'No active connection'` ⇒ 把健康的在途服务器误报为失败 + 丢掉真实原因；
 * 2. `closeAll()` 不关闭 SDK `Client` ⇒ stdio 子进程泄漏。
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { mcpConnectionManager } from '@openliri/mcp/MCPConnectionManager';
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import {
  MCPServerStatus,
  type ConnectedMCPServer,
  type MCPServerConnection,
  type ScopedMcpServerConfig,
} from '@openliri/mcp/types';

/** 仅注册、**不连接**的探针服务器名 */
const PROBE = 'guard-probe';

const CONFIG: ScopedMcpServerConfig = {
  type: 'stdio',
  command: 'echo',
  args: [],
  scope: 'local',
};

describe('MCP 连接管理器诊断口径与关闭语义（真实 e2e 缺陷守卫）', () => {
  afterAll(async () => {
    await mcpConnectionManager.closeAll();
  });

  it('已注册但未落入 clientCache ⇒ pending（非 failed），且不编造错误文案', () => {
    getMCPServerManager().addServer(PROBE, CONFIG);

    const rec = mcpConnectionManager.getServer(PROBE);
    expect(rec?.type).toBe('pending');
    // 不得出现兜底编造文案（`FailedMCPServer.error` 仅在有真实原因时才带值）
    expect((rec as { error?: string }).error).toBeUndefined();
  });

  it('getServers() 对同一情形同样报 pending', () => {
    // 2026-11-20 修 flaky：本用例原先依赖**上一个用例**注册的 PROBE（随机顺序下先跑即红）。
    // 注册动作前移到本用例内 ⇒ 每个用例自带前置条件，顺序无关。
    getMCPServerManager().addServer(PROBE, CONFIG);

    const rec = mcpConnectionManager.getServers().find((s) => s.name === PROBE);
    expect(rec?.type).toBe('pending');
  });

  it('外部模块回填已连接连接 ⇒ 同步可见 connected 且工具缓存可读取', () => {
    getMCPServerManager().addServer('guard-external', CONFIG);
    const fakeConnected = {
      name: 'guard-external',
      type: 'connected',
      config: CONFIG,
      capabilities: {},
      client: { onclose: null },
      cleanup: async () => {},
    } as unknown as ConnectedMCPServer;
    const tools = [
      { name: 'probe_tool', description: 'probe' },
    ] as unknown as Parameters<
      typeof mcpConnectionManager.registerExternalConnection
    >[1];

    mcpConnectionManager.registerExternalConnection(fakeConnected, tools);

    expect(mcpConnectionManager.getServer('guard-external')?.type).toBe(
      'connected'
    );
    expect(mcpConnectionManager.getSdkClient('guard-external')).toBe(
      fakeConnected.client
    );
    expect(mcpConnectionManager.getServerTools('guard-external')).toEqual(
      tools
    );
    // 投影状态必须为 CONNECTED：供文档健康检查等消费方按投影判定存活
    expect(
      getMCPServerManager()
        .getServerInfos()
        .find((info) => info.name === 'guard-external')?.status
    ).toBe(MCPServerStatus.CONNECTED);
  });

  it('替换同名外部连接 ⇒ 关闭旧连接且不把新连接覆盖为失败', async () => {
    getMCPServerManager().addServer('guard-replace', CONFIG);
    let oldCleanups = 0;
    const oldConn = {
      name: 'guard-replace',
      type: 'connected',
      config: CONFIG,
      capabilities: {},
      client: { onclose: (() => {}) as (() => void) | null },
      cleanup: async () => {
        oldCleanups += 1;
      },
    } as unknown as ConnectedMCPServer;
    const newConn = {
      name: 'guard-replace',
      type: 'connected',
      config: CONFIG,
      capabilities: {},
      client: { onclose: null },
      cleanup: async () => {},
    } as unknown as ConnectedMCPServer;

    mcpConnectionManager.registerExternalConnection(oldConn, []);
    mcpConnectionManager.registerExternalConnection(newConn, []);

    expect(oldConn.client.onclose).toBeUndefined();
    expect(oldCleanups).toBe(1);
    expect(mcpConnectionManager.getServer('guard-replace')).toBe(newConn);
  });

  it('closeAll() 会关闭 SDK Client（调用其 cleanup）', async () => {
    let cleanupCalls = 0;
    const fakeConnected = {
      name: 'guard-cached',
      type: 'connected',
      config: CONFIG,
      capabilities: {},
      cleanup: async () => {
        cleanupCalls += 1;
      },
    } as unknown as ConnectedMCPServer;

    // 注入私有缓存（仅测试需要；生产入口是 `initialize` 的批量刷新）
    (
      mcpConnectionManager as unknown as {
        clientCache: Map<string, MCPServerConnection>;
      }
    ).clientCache.set('guard-cached', fakeConnected);

    await mcpConnectionManager.closeAll();

    expect(cleanupCalls).toBe(1);
  });
});
