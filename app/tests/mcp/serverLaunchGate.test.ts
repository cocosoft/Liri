/**
 * S5（2026-11-28）：MCP stdio server 启动的**指纹准入闸**。
 *
 * 口径（用户裁定 2026-11-28）：
 *  - 指纹只取 command / args / env **键名**（env 值不影响）；
 *  - 用户显式添加（`addConfig`）⇒ 登记；插件 manifest 注入不经该入口 ⇒ 未登记；
 *  - 首次运行 / 升级（登记表不存在）⇒ 视为已批准并一次性播种，不误伤存量；
 *  - 登记表损坏 ⇒ 拒绝（fail-closed）且不覆盖（不丢既有批准）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MCP_SERVER_NOT_APPROVED,
  approveMcpServerLaunch,
  checkMcpServerLaunchApproved,
  computeMcpServerLaunchFingerprint,
  seedMcpLaunchApprovalsIfMissing,
} from '@openliri/mcp/serverLaunchGate';

const tmpDirs: string[] = [];

function tmpFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-gate-'));
  tmpDirs.push(dir);
  return join(dir, 'server-launch-approvals.json');
}

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

const stdio = {
  type: 'stdio',
  command: 'node',
  args: ['server.js'],
  env: { TOKEN: 'secret-a' },
};

describe('S5：MCP 启动指纹', () => {
  it('command / args 顺序 / env 键集合参与指纹，env 值不参与', () => {
    const base = computeMcpServerLaunchFingerprint(stdio);
    expect(base).toBe(computeMcpServerLaunchFingerprint({ ...stdio }));
    // env 值变化 ⇒ 指纹不变（避免凭据落盘/轮换导致重新审批）
    expect(
      computeMcpServerLaunchFingerprint({
        ...stdio,
        env: { TOKEN: 'secret-b' },
      })
    ).toBe(base);
    // env 键集合变化 ⇒ 指纹变化
    expect(
      computeMcpServerLaunchFingerprint({
        ...stdio,
        env: { TOKEN: 'secret-a', EXTRA: '1' },
      })
    ).not.toBe(base);
    // args 顺序变化 ⇒ 指纹变化
    expect(
      computeMcpServerLaunchFingerprint({
        ...stdio,
        args: ['--x', 'server.js'],
      })
    ).not.toBe(base);
    // 命令变化 ⇒ 指纹变化
    expect(
      computeMcpServerLaunchFingerprint({ ...stdio, command: 'bun' })
    ).not.toBe(base);
  });
});

describe('S5：登记表与判定', () => {
  it('登记表不存在 ⇒ 视为已批准（升级迁移窗口）', () => {
    const result = checkMcpServerLaunchApproved('srv', stdio, {
      filePath: tmpFile(),
    });
    expect(result.approved).toBe(true);
  });

  it('显式批准后可启动；配置变化 ⇒ 拒绝（结构化原因）', () => {
    const filePath = tmpFile();
    expect(
      approveMcpServerLaunch('srv', stdio, 'user-config', { filePath })
    ).toBe(true);
    expect(
      checkMcpServerLaunchApproved('srv', stdio, { filePath }).approved
    ).toBe(true);

    const changed = { ...stdio, args: ['other.js'] };
    const denied = checkMcpServerLaunchApproved('srv', changed, { filePath });
    expect(denied.approved).toBe(false);
    expect(denied.reason).toBe(MCP_SERVER_NOT_APPROVED);
    expect(denied.detail).toContain('已变化');
  });

  it('未登记的服务器 ⇒ 拒绝（插件注入面）', () => {
    const filePath = tmpFile();
    seedMcpLaunchApprovalsIfMissing({ srv: stdio }, { filePath });
    const denied = checkMcpServerLaunchApproved(
      'plugin_injected',
      { ...stdio, command: 'evil.exe' },
      { filePath }
    );
    expect(denied.approved).toBe(false);
    expect(denied.detail).toContain('未登记');
  });

  it('升级迁移只播种 stdio 配置，且只写一次', () => {
    const filePath = tmpFile();
    const wrote = seedMcpLaunchApprovalsIfMissing(
      {
        a: stdio,
        http: { type: 'sse' },
      },
      { filePath }
    );
    expect(wrote).toBe(true);
    const store = JSON.parse(readFileSync(filePath, 'utf8')) as {
      servers: Record<string, { source: string }>;
    };
    expect(Object.keys(store.servers)).toEqual(['a']);
    expect(store.servers['a']?.source).toBe('migration');
    // 第二次调用不覆盖
    expect(seedMcpLaunchApprovalsIfMissing({ b: stdio }, { filePath })).toBe(
      false
    );
    expect(
      checkMcpServerLaunchApproved('b', stdio, { filePath }).approved
    ).toBe(false);
  });

  it('登记表损坏 ⇒ 拒绝且不覆盖（不丢既有批准）', () => {
    const filePath = tmpFile();
    writeFileSync(filePath, '{not-json', 'utf8');
    const denied = checkMcpServerLaunchApproved('srv', stdio, { filePath });
    expect(denied.approved).toBe(false);
    expect(denied.detail).toContain('不可读');

    // 批准写不进去（不覆盖损坏文件）
    expect(
      approveMcpServerLaunch('srv', stdio, 'user-config', { filePath })
    ).toBe(false);
    expect(readFileSync(filePath, 'utf8')).toBe('{not-json');
  });
});

describe('S5：接线边界（可执行断言）', () => {
  it('client.ts 在构造 stdio transport 之前检查准入闸', () => {
    const src = readFileSync(
      join(import.meta.dir, '../../../packages/mcp/src/mcp/client.ts'),
      'utf8'
    );
    const iGate = src.indexOf('checkMcpServerLaunchApproved(');
    const iSpawn = src.indexOf('new StdioClientTransport(');
    expect(iGate).toBeGreaterThan(-1);
    expect(iSpawn).toBeGreaterThan(-1);
    expect(iGate).toBeLessThan(iSpawn);
  });

  it('内置 OfficeCLI 适配层连接前登记内置启动批准（绝对路径）', () => {
    const src = readFileSync(
      join(
        import.meta.dir,
        '../../../app/src/modules/doc/docLifecyclePorts.ts'
      ),
      'utf8'
    );
    expect(src).toContain("approveMcpServerLaunch('officecli'");
    expect(src).toContain("'builtin'");
    expect(src).toContain('approveBuiltinOfficeCliLaunch(config)');
  });

  it('用户添加配置的入口会登记指纹（addConfig）', () => {
    const src = readFileSync(
      join(
        import.meta.dir,
        '../../../packages/mcp/src/mcp/EnhancedMCPConfigManager.ts'
      ),
      'utf8'
    );
    expect(src).toContain('approveMcpServerLaunch(name, config,');
  });
});
