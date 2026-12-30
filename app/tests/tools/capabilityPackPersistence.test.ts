/**
 * T2：能力包 installed/enabled 状态跨重启持久化。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CapabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import { createFileCapabilityPackStateStore } from '../../src/tools/packs/CapabilityPackPersistence';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStatePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-pack-state-'));
  tempDirs.push(dir);
  return join(dir, 'state.json');
}

describe('CapabilityPackRegistry 状态持久化（T2）', () => {
  it('install/enable 状态写入磁盘，新 registry 重建后恢复', () => {
    const statePath = makeStatePath();
    const first = new CapabilityPackRegistry({
      flagRules: {},
      stateStore: createFileCapabilityPackStateStore(statePath),
    });
    first.install('office-doc');
    expect(first.enable('media-image')).toBe(true);

    const second = new CapabilityPackRegistry({
      flagRules: {},
      stateStore: createFileCapabilityPackStateStore(statePath),
    });
    expect(second.getState('office-doc')).toBe('installed');
    expect(second.getState('media-image')).toBe('enabled');
    second.install('office-doc');
    expect(second.getState('office-doc')).toBe('installed');
  });

  it('unload 不丢失已启用意图，重启后仍为 enabled', async () => {
    const statePath = makeStatePath();
    const first = new CapabilityPackRegistry({
      flagRules: {},
      stateStore: createFileCapabilityPackStateStore(statePath),
    });
    expect(await first.load('media-image')).toBe(true);
    await first.unload('media-image');
    expect(first.getState('media-image')).toBe('unloaded');

    const restarted = new CapabilityPackRegistry({
      flagRules: {},
      stateStore: createFileCapabilityPackStateStore(statePath),
    });
    expect(restarted.getState('media-image')).toBe('enabled');
  });

  it('损坏的状态文件不阻止启动（按未安装处理）', () => {
    const statePath = makeStatePath();
    writeFileSync(statePath, '{not-json');
    const registry = new CapabilityPackRegistry({
      flagRules: {},
      stateStore: createFileCapabilityPackStateStore(statePath),
    });
    expect(registry.getState('office-doc')).toBe('unloaded');
  });
});
