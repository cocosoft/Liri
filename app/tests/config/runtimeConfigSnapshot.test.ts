/**
 * CFG-4：RuntimeConfigSnapshot 指纹 / 来源一致性与 ConfigManager 写入联动。
 *
 * 固定以下语义：
 * - 同值同 hash（对象键顺序不影响指纹；值变则指纹变）；
 * - 源配置变化只影响 sourceFingerprint，运行值变化只影响 fingerprint；
 * - 每次写入 revision 递增且快照元信息随 ConfigManager 写入同步。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigManager,
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
  getRuntimeConfigSourceSnapshot,
  hashRuntimeConfigValue,
  setRuntimeConfigSnapshot,
} from '@openliri/infra/config';

describe('RuntimeConfigSnapshot hash 与来源一致性', () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
  });

  test('同值同 hash：对象键顺序不影响指纹，值变化则指纹变化', () => {
    const a = { theme: 'dark', features: { beta: true, alpha: 1 } };
    const b = { features: { alpha: 1, beta: true }, theme: 'dark' };
    expect(hashRuntimeConfigValue(a)).toBe(hashRuntimeConfigValue(b));
    expect(hashRuntimeConfigValue(a)).not.toBe(
      hashRuntimeConfigValue({
        theme: 'light',
        features: { beta: true, alpha: 1 },
      })
    );
  });

  test('fingerprint 随运行时值变化、sourceFingerprint 随源配置变化、revision 递增', () => {
    const runtime = { theme: 'dark', a: 1 };
    const source = { theme: 'dark', a: 1 };
    setRuntimeConfigSnapshot(runtime, source);
    const first = getRuntimeConfigSnapshotMetadata();
    expect(first).not.toBeNull();
    expect(first!.fingerprint).toBe(hashRuntimeConfigValue(runtime));
    expect(first!.sourceFingerprint).toBe(hashRuntimeConfigValue(source));
    expect(first!.revision).toBe(1);

    // 同值的新对象：两个指纹稳定，revision 仍递增
    setRuntimeConfigSnapshot({ ...runtime }, { ...source });
    const sameValues = getRuntimeConfigSnapshotMetadata();
    expect(sameValues!.fingerprint).toBe(first!.fingerprint);
    expect(sameValues!.sourceFingerprint).toBe(first!.sourceFingerprint);
    expect(sameValues!.revision).toBe(first!.revision + 1);

    // 仅源配置变化：fingerprint 不变，sourceFingerprint 变化
    setRuntimeConfigSnapshot(runtime, { ...source, external: 'changed' });
    const sourceChanged = getRuntimeConfigSnapshotMetadata();
    expect(sourceChanged!.fingerprint).toBe(first!.fingerprint);
    expect(sourceChanged!.sourceFingerprint).not.toBe(first!.sourceFingerprint);

    // 仅运行时值变化：fingerprint 变化，sourceFingerprint 保持
    setRuntimeConfigSnapshot({ ...runtime, a: 2 }, source);
    const runtimeChanged = getRuntimeConfigSnapshotMetadata();
    expect(runtimeChanged!.fingerprint).not.toBe(first!.fingerprint);
    expect(runtimeChanged!.sourceFingerprint).toBe(first!.sourceFingerprint);
  });

  test('未提供 sourceConfig 时 sourceFingerprint 为 null，快照引用一致', () => {
    const runtime = { theme: 'dark' };
    setRuntimeConfigSnapshot(runtime);
    expect(getRuntimeConfigSnapshot()).toBe(runtime);
    expect(getRuntimeConfigSourceSnapshot()).toBeNull();
    expect(getRuntimeConfigSnapshotMetadata()?.sourceFingerprint).toBeNull();
  });

  test('ConfigManager 写入后快照元信息同步更新（saveGlobalConfig / mutateConfigFile）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-snapshot-'));
    try {
      const configPath = join(dir, 'config.json');
      const manager = new ConfigManager(configPath);
      manager.enableConfigs();

      const before = manager.getRuntimeSnapshot();
      const metaBefore = getRuntimeConfigSnapshotMetadata();
      expect(before).not.toBeNull();
      expect(metaBefore).not.toBeNull();
      expect(before!.fingerprint).toBe(metaBefore!.fingerprint);
      expect(before!.revision).toBe(metaBefore!.revision);
      expect(before!.fingerprint).toBe(
        hashRuntimeConfigValue(getRuntimeConfigSnapshot()!)
      );

      manager.saveGlobalConfig((config) => ({ ...config, theme: 'light' }));
      const saved = manager.getRuntimeSnapshot();
      const metaSaved = getRuntimeConfigSnapshotMetadata();
      expect(saved!.revision).toBe(metaBefore!.revision + 1);
      expect(metaSaved!.revision).toBe(saved!.revision);
      expect(saved!.fingerprint).toBe(
        hashRuntimeConfigValue(getRuntimeConfigSnapshot()!)
      );
      expect(saved!.fingerprint).not.toBe(before!.fingerprint);
      expect(
        (JSON.parse(readFileSync(configPath, 'utf-8')) as { theme?: string })
          .theme
      ).toBe('light');

      manager.mutateConfigFile((draft) => {
        draft.theme = 'dark';
      });
      const mutated = manager.getRuntimeSnapshot();
      expect(mutated!.revision).toBe(saved!.revision + 1);
      expect(mutated!.fingerprint).toBe(
        hashRuntimeConfigValue(getRuntimeConfigSnapshot()!)
      );
      expect(mutated!.fingerprint).not.toBe(saved!.fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
