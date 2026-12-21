/**
 * 审批超时策略（2026-12-21）过期扫描集成：
 * - 默认关闭：TTL 到期 ⇒ expired（既有行为）；
 * - 显式开启 + 低风险工作区内写 ⇒ 过期扫描前置自动批准为 replied（不再过期）；
 * - 开启但高风险（shell）/工作区外 ⇒ 仍按超时拒绝（expired）。
 *
 * 用全局 `inboxManager` 单例（与 `resolveInboxApproval` 同库）：
 * 测试数据目录由 preload 隔离到临时目录，不触碰生产库。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import { inboxManager } from '@openliri/service/runtime/InboxManager';

const originalGetConfigValue = configManager.getConfigValue.bind(configManager);
let autoApproveEnabled = false;

beforeEach(() => {
  autoApproveEnabled = false;
  (
    configManager as unknown as {
      getConfigValue: typeof configManager.getConfigValue;
    }
  ).getConfigValue = ((key: string) => {
    if (key === 'permission.approvalTimeoutAutoApprove') {
      return autoApproveEnabled;
    }
    return originalGetConfigValue(key);
  }) as typeof configManager.getConfigValue;
});

afterEach(() => {
  (
    configManager as unknown as {
      getConfigValue: typeof configManager.getConfigValue;
    }
  ).getConfigValue = originalGetConfigValue;
});

function approvalInput(sessionId: string, metadata: Record<string, unknown>) {
  return {
    sessionId,
    type: 'approval' as const,
    title: '工具审批: file_write',
    message: '写入工作区文件',
    offlineCapable: true,
    source: 'permission' as const,
    metadata: {
      toolName: 'file_write',
      risk: 'write',
      workspaceMarker: 'inside',
      ...metadata,
    },
  };
}

describe('超时策略 × 过期扫描', () => {
  it('默认关闭 ⇒ 到期卡过期（不自动批准）', async () => {
    const item = await inboxManager.submit(approvalInput('s-timeout-off', {}));
    await inboxManager.expireOlderThan(-1);
    expect((await inboxManager.get(item.id))?.status).toBe('expired');
  });

  it('开启 + 低风险工作区内写 ⇒ 自动批准为 replied', async () => {
    autoApproveEnabled = true;
    const item = await inboxManager.submit(approvalInput('s-timeout-on', {}));
    await inboxManager.expireOlderThan(-1);
    expect((await inboxManager.get(item.id))?.status).toBe('replied');
  });

  it('开启但 shell / 工作区外 ⇒ 仍按超时拒绝（expired）', async () => {
    autoApproveEnabled = true;
    const shellItem = await inboxManager.submit(
      approvalInput('s-timeout-shell', {
        toolName: 'bash',
        risk: 'shell',
        workspaceMarker: 'inside',
      })
    );
    const outsideItem = await inboxManager.submit(
      approvalInput('s-timeout-outside', { workspaceMarker: 'outside' })
    );
    await inboxManager.expireOlderThan(-1);
    expect((await inboxManager.get(shellItem.id))?.status).toBe('expired');
    expect((await inboxManager.get(outsideItem.id))?.status).toBe('expired');
  });
});
