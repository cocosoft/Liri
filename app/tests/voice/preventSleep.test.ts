/**
 * 跨平台防休眠命令构造回归（P2-04）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import {
  buildSleepInhibitorSpec,
  startPreventSleep,
  stopPreventSleep,
  forceStopPreventSleep,
} from '@openliri/service/services/voice/preventSleep';

afterEach(() => {
  forceStopPreventSleep();
  setSpawnImpl(realSpawn);
});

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

  it('引用计数只启动一次，全部 stop 后终止并 unref 防休眠进程', () => {
    let spawnCount = 0;
    let killCount = 0;
    let unrefCount = 0;
    const fakeSpawn = (() => {
      spawnCount++;
      return {
        unref: () => {
          unrefCount++;
        },
        on: () => {},
        kill: () => {
          killCount++;
          return true;
        },
      };
    }) as unknown as SpawnFn;
    setSpawnImpl(fakeSpawn);

    startPreventSleep();
    startPreventSleep();
    expect(spawnCount).toBe(1);
    expect(unrefCount).toBe(1);

    stopPreventSleep();
    expect(killCount).toBe(0);
    stopPreventSleep();
    expect(killCount).toBe(1);
  });
});
