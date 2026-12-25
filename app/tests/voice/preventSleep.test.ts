/**
 * 跨平台防休眠命令构造回归（P2-04）
 */
import { describe, it, expect } from 'bun:test';
import { buildSleepInhibitorSpec } from '@openliri/service/services/voice/preventSleep';

describe('preventSleep platform commands', () => {
  it('macOS 使用 caffeinate', () => {
    expect(buildSleepInhibitorSpec('darwin')).toEqual({
      command: 'caffeinate',
      args: ['-dim', '-t', '300'],
    });
  });

  it('Linux 使用 systemd-inhibit', () => {
    const spec = buildSleepInhibitorSpec('linux');
    expect(spec?.command).toBe('systemd-inhibit');
    expect(spec?.args).toContain('--what=idle:sleep');
    expect(spec?.args).toContain('sleep');
  });

  it('Windows 使用 PowerShell SetThreadExecutionState', () => {
    const spec = buildSleepInhibitorSpec('win32');
    expect(spec?.command).toBe('powershell');
    expect(spec?.args.join(' ')).toContain('SetThreadExecutionState');
    expect(spec?.args.join(' ')).toContain('Start-Sleep');
  });

  it('不支持的平台返回 null', () => {
    expect(buildSleepInhibitorSpec('freebsd')).toBeNull();
  });
});
