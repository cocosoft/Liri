// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * O1-1：编排能力/门控注册表回归（EC-5 A6 无死配置）。
 *
 * 锁定：
 *  1. 必需能力条目齐全（PRO_SWARM / COMPETITIVE_STRATEGY / SELF_VERIFY_PATTERN /
 *     SWARM_VERIFY_RETRY / LONG_TASK_AUTO_ESCALATION / COLLABORATION）；
 *  2. 每个 feature-flag 条目的 flag 在 `FEATURE_FLAGS` 内，且 consumers 源码路径真实存在
 *     （每条能力都有真实读取方，不留死开关）；
 *  3. 门控 on/off：PRO_SWARM env、COMPETITIVE_STRATEGY/SELF_VERIFY_PATTERN 用户设置、
 *     LONG_TASK_AUTO_ESCALATION 设置级 opt-out；
 *  4. 预留能力（COLLABORATION）明确 reserved、enabled=null、无消费者，不宣称可用。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configManager } from '@openliri/infra/config';
import { FEATURE_FLAGS } from '@openliri/kernel';
import {
  getOrchestrationCapability,
  listOrchestrationCapabilities,
} from '@openliri/infra/config/orchestrationCapabilities';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

const savedEnv: Record<string, string | undefined> = {};
const savedConfig: Record<string, unknown> = {};

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

function setConfigAndRemember(key: string, value: unknown): void {
  if (!(key in savedConfig)) {
    savedConfig[key] = configManager.getConfigValue(key);
  }
  configManager.setConfigValue(key, value);
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  for (const [key, value] of Object.entries(savedConfig)) {
    if (value === undefined) configManager.deleteConfigValue(key);
    else configManager.setConfigValue(key, value);
    delete savedConfig[key];
  }
});

describe('O1-1 编排能力/门控注册表（A6）', () => {
  it('必需能力条目齐全，消费者源码路径真实存在且 feature flag 存在', () => {
    const caps = listOrchestrationCapabilities();
    const ids = new Set(caps.map((c) => c.id));
    for (const required of [
      'PRO_SWARM',
      'COMPETITIVE_STRATEGY',
      'SELF_VERIFY_PATTERN',
      'SWARM_VERIFY_RETRY',
      'LONG_TASK_AUTO_ESCALATION',
      'COLLABORATION',
    ]) {
      expect(ids.has(required)).toBe(true);
    }
    for (const cap of caps) {
      if (cap.kind === 'reserved') {
        expect(cap.availability).toBe('reserved');
        expect(cap.enabled).toBeNull();
        expect(cap.consumers).toEqual([]);
        continue;
      }
      expect(cap.consumers.length).toBeGreaterThan(0);
      expect(cap.entries.length).toBeGreaterThan(0);
      for (const consumer of cap.consumers) {
        const path = join(REPO_ROOT, consumer);
        expect(existsSync(path)).toBe(true);
        // 真实读取方：文件内容必须实际引用该开关/设置（而非仅路径存在）
        const source = readFileSync(path, 'utf-8');
        const referenced =
          source.includes(cap.id) ||
          (cap.settingsKey ? source.includes(cap.settingsKey) : false);
        expect(referenced, `${consumer} 未引用 ${cap.id}`).toBe(true);
      }
      if (cap.kind === 'feature-flag') {
        expect(
          Object.prototype.hasOwnProperty.call(FEATURE_FLAGS, cap.id)
        ).toBe(true);
      }
      expect(cap.availability).toBe(cap.enabled ? 'available' : 'unavailable');
    }
  });

  it('PRO_SWARM：默认 false（gated），env 关闭/开启均生效', () => {
    // 测试 preload 为既有 AgentTool tasks[] 用例开启了该开关；本用例显式关闭验证门控
    setEnv('FEATURE_PRO_SWARM', 'false');
    const off = getOrchestrationCapability('PRO_SWARM')!;
    expect(off.defaultValue).toBe(false);
    expect(off.enabled).toBe(false);
    expect(off.availability).toBe('unavailable');
    expect(off.env).toBe('FEATURE_PRO_SWARM');

    setEnv('FEATURE_PRO_SWARM', 'true');
    const on = getOrchestrationCapability('PRO_SWARM')!;
    expect(on.enabled).toBe(true);
    expect(on.availability).toBe('available');
  });

  it('COMPETITIVE_STRATEGY：默认 false；features.competitiveStrategy=true 生效', () => {
    const off = getOrchestrationCapability('COMPETITIVE_STRATEGY')!;
    expect(off.defaultValue).toBe(false);
    expect(off.enabled).toBe(false);
    expect(off.settingsKey).toBe('features.competitiveStrategy');

    setConfigAndRemember('features', { competitiveStrategy: true });
    const on = getOrchestrationCapability('COMPETITIVE_STRATEGY')!;
    expect(on.enabled).toBe(true);
  });

  it('SELF_VERIFY_PATTERN：默认 true；features.selfVerifyPattern=false 可回退', () => {
    const on = getOrchestrationCapability('SELF_VERIFY_PATTERN')!;
    expect(on.defaultValue).toBe(true);
    expect(on.enabled).toBe(true);
    expect(on.settingsKey).toBe('features.selfVerifyPattern');

    setConfigAndRemember('features', { selfVerifyPattern: false });
    const off = getOrchestrationCapability('SELF_VERIFY_PATTERN')!;
    expect(off.enabled).toBe(false);
    expect(off.availability).toBe('unavailable');
  });

  it('LONG_TASK_AUTO_ESCALATION：默认开；settings.longTaskAutoEscalation=false 关闭', () => {
    const on = getOrchestrationCapability('LONG_TASK_AUTO_ESCALATION')!;
    expect(on.defaultValue).toBe(true);
    expect(on.enabled).toBe(true);
    expect(on.settingsKey).toBe('settings.longTaskAutoEscalation');

    setConfigAndRemember('settings.longTaskAutoEscalation', false);
    const off = getOrchestrationCapability('LONG_TASK_AUTO_ESCALATION')!;
    expect(off.enabled).toBe(false);
    expect(off.availability).toBe('unavailable');
  });

  it('COLLABORATION：预留能力（reserved），不宣称可用', () => {
    const cap = getOrchestrationCapability('COLLABORATION')!;
    expect(cap.kind).toBe('reserved');
    expect(cap.enabled).toBeNull();
    expect(cap.defaultValue).toBeNull();
    expect(cap.availability).toBe('reserved');
    expect(cap.consumers).toEqual([]);
    expect(cap.entries).toEqual([]);
    expect(cap.note).toContain('预留');
  });
});
