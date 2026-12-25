/**
 * PTC/code_run 平台隔离补强（Phase 3 余项）：
 * - macOS code_run 关闭网络（与 Linux `--net-deny` 对齐）；
 * - Windows 把 RSS 上限下成 helper Job Object `--mem-mb`（原生硬上限）。
 */
import { describe, expect, it } from 'bun:test';
import { buildCodeRunMacOSSandboxProfile } from '@openliri/tool-code/CodeRunner/MacOSSandboxRunner';
import { buildCodeRunWinSandboxArgv } from '@openliri/tool-code/CodeRunner/WindowsSandboxRunner';

describe('code_run 平台隔离补强', () => {
  it('macOS profile：默认拒绝、写白名单、无网络放行', () => {
    const profile = buildCodeRunMacOSSandboxProfile(['/tmp/liri-ptc-test']);
    expect(profile).toContain('(deny default)');
    expect(profile).toContain('/tmp/liri-ptc-test');
    expect(profile).not.toContain('(allow network*)');
  });

  it('Windows argv：maxRssMb ⇒ --mem-mb；null/0 ⇒ 不下发', () => {
    const argv = buildCodeRunWinSandboxArgv({
      runtimePath: 'C:\\bun\\bun.exe',
      wrapperPath: 'C:\\run\\wrapper.ts',
      timeoutMs: 0,
      maxRssMb: 512,
    });
    const idx = argv.indexOf('--mem-mb');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(argv[idx + 1]).toBe('512');

    const noLimit = buildCodeRunWinSandboxArgv({
      runtimePath: 'C:\\bun\\bun.exe',
      wrapperPath: 'C:\\run\\wrapper.ts',
      timeoutMs: 0,
      maxRssMb: null,
    });
    expect(noLimit).not.toContain('--mem-mb');
  });
});
