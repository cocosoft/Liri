// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：CLI `/permissions tier`（及 `mode set <档位>`）接入三档默认安全 preset。
 *
 * 锁住：
 *  ① `tier show` 展示三档与底层映射（来自 resolveSecurityTier，不在命令里拼值）；
 *  ② `tier set workspace` 写全局权限模式 + 会话 meta + 沙箱权限级；
 *  ③ `mode set ask` 走同一 preset（不再按旧 5 档报「无效权限模式」）；
 *  ④ `full` 必须显式 `--confirm`，未确认时不改任何状态；
 *  ⑤ 非法档位被拒并列出可用档位。
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PermissionMode } from '@openliri/infra/permission';
import {
  ConfigManager,
  configManager,
  getConfigManager,
  setConfigManagerForTest,
} from '@openliri/infra/config';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

interface MetaCall {
  sessionId: string;
  meta: Record<string, unknown>;
}

let mode: PermissionMode = 'default';
let setCalls: PermissionMode[] = [];
let metaCalls: MetaCall[] = [];
let originalManager: ConfigManager;
let tempDir = '';
let testManager: ConfigManager;

const manager = {
  getMode: () => mode,
  setMode: (next: PermissionMode) => {
    mode = next;
    setCalls.push(next);
  },
  // 现有测试/命令只读这些方法；本用例不涉及规则写入
  getRuleManager: () => ({
    addRule: () => undefined,
    removeRule: () => undefined,
    getRules: () => [],
  }),
};

const coreAPIStub = {
  getChatManager: () => ({
    getPermissionManager: () => manager,
    setPermissionManager: () => undefined,
  }),
  updateSessionMeta: async (
    sessionId: string,
    meta: Record<string, unknown>
  ) => {
    metaCalls.push({ sessionId, meta });
    return { updatedAt: new Date() };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

beforeAll(() => {
  // 隔离配置：不触碰 ~/.pyapp/config.json，只写临时 config.json
  originalManager = getConfigManager();
  tempDir = mkdtempSync(join(tmpdir(), 'perm-tier-cmd-cfg-'));
  writeFileSync(join(tempDir, 'config.json'), '{}', 'utf-8');
  testManager = new ConfigManager(join(tempDir, 'config.json'));
  testManager.enableConfigs();
  setConfigManagerForTest(testManager);
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  setConfigManagerForTest(originalManager);
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  mode = 'default';
  setCalls = [];
  metaCalls = [];
  // 先置为 readonly，便于断言各档确实写入了 preset.permissionLevel
  testManager.setValue('sandbox.permissionLevel', 'readonly');
});

const { default: permissionsCommand } =
  await import('../../src/commands/builtin/permissions/Permissions');
const { resolveSecurityTier } = await import('@openliri/infra/permission');

describe('/permissions tier 接入三档 preset', () => {
  test('① show 列出三档与底层映射', async () => {
    const result = await permissionsCommand.execute('tier show', {});
    expect(result.success).toBe(true);
    expect(result.message).toContain('resolveSecurityTier');
    const preset = resolveSecurityTier('workspace');
    expect(result.message).toContain(`approval=${preset.approvalMode}`);
    expect(result.message).toContain(`permission=${preset.permissionMode}`);
    expect(result.message).toContain(`sandbox=${preset.permissionLevel}`);
    expect(result.message).toContain('ask');
    expect(result.message).toContain('full');
  });

  test('② tier set workspace 写全局模式 + 会话 meta + 沙箱权限级', async () => {
    const result = await permissionsCommand.execute('tier set workspace', {
      sessionId: 's-1',
    });
    const preset = resolveSecurityTier('workspace');
    expect(result.success).toBe(true);
    expect(setCalls).toEqual([preset.permissionMode]);
    expect(metaCalls).toEqual([
      {
        sessionId: 's-1',
        meta: {
          approvalMode: preset.approvalMode,
          permissionMode: preset.permissionMode,
          sandboxPermissionLevel: preset.permissionLevel,
        },
      },
    ]);
    expect(configManager.getValue('sandbox.permissionLevel')).toBe(
      preset.permissionLevel
    );
    expect(result.message).toContain('仅工作区');
  });

  test('③ mode set ask 复用同一 preset（旧 5 档校验之外的合法入口）', async () => {
    const result = await permissionsCommand.execute('mode set ask', {});
    const preset = resolveSecurityTier('ask');
    expect(result.success).toBe(true);
    expect(setCalls).toEqual([preset.permissionMode]);
    expect(configManager.getValue('sandbox.permissionLevel')).toBe(
      preset.permissionLevel
    );
    // 无会话上下文时不伪造会话落库
    expect(metaCalls).toEqual([]);
    expect(result.message).toContain('未在会话上下文');
  });

  test('④ full 未带 --confirm ⇒ 拒绝且不改状态', async () => {
    const result = await permissionsCommand.execute('tier set full', {
      sessionId: 's-1',
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain('--confirm');
    expect(setCalls).toEqual([]);
    expect(metaCalls).toEqual([]);
    expect(configManager.getValue('sandbox.permissionLevel')).toBe('readonly');
  });

  test('④ full 带 --confirm ⇒ 应用 bypass + full 沙箱', async () => {
    const result = await permissionsCommand.execute('tier set full --confirm', {
      sessionId: 's-1',
    });
    const preset = resolveSecurityTier('full');
    expect(result.success).toBe(true);
    expect(setCalls).toEqual([preset.permissionMode]);
    expect(metaCalls[0]?.meta).toEqual({
      approvalMode: preset.approvalMode,
      permissionMode: preset.permissionMode,
      sandboxPermissionLevel: preset.permissionLevel,
    });
    expect(configManager.getValue('sandbox.permissionLevel')).toBe(
      preset.permissionLevel
    );
    expect(result.message).toContain('全开');
  });

  test('⑤ 非法档位被拒并列出可用档位', async () => {
    const result = await permissionsCommand.execute('tier set root', {});
    expect(result.success).toBe(false);
    expect(result.message).toContain('无效的安全档位: root');
    expect(result.message).toContain('workspace, ask, full');
    expect(setCalls).toEqual([]);
  });
});
