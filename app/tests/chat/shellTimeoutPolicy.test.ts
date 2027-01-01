// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-3（2026-12-28 / issue #1818）：命令超时模型可设 + 外层包装器对齐 + 去轮询文案
 *
 * 钉死：
 * 1. 超时策略单一事实源（默认合入零行为变更：60s 默认 / 300s 宿主上限）；
 * 2. 外层有效超时 = min(工具自报 + 余量, 宿主上限)；宿主硬上限强制生效；
 * 3. 默认上限下 bash/powershell/code_run 的超上限请求被快速拒绝并给出可行动文案；
 *    调大 settings.shellTimeout.maxTimeoutMs 后同一请求通过校验；
 * 4. 超时错误文案统一包含「调大 timeout / task_list / task_output / 避免短 sleep 轮询」。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  AGENT_TIMEOUT_SETTINGS_KEY,
  AGENT_TOOL_TIMEOUT_ENV,
  DEFAULT_AGENT_TOOL_TIMEOUT_MS,
  DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
  DEFAULT_SHELL_TIMEOUT_CAP_MS,
  SHELL_TIMEOUT_GRACE_MS,
  SHELL_TIMEOUT_SETTINGS_KEY,
  formatShellTimeoutError,
  normalizeShellTimeoutPolicy,
  resolveAgentToolTimeoutMs,
  resolveEffectiveToolTimeoutMs,
  resolveShellTimeoutPolicy,
  timeoutRemediationHint,
  validateShellTimeoutRequest,
} from '@openliri/infra/config/shellTimeoutPolicy';
import { withToolTimeout } from '../../src/chat/services/ToolTimeoutWrapper.js';
import { BashTool } from '@openliri/tool-runtime/bash/BashTool';
import { PowerShellTool } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

describe('shellTimeoutPolicy：归一化与默认值（合入零行为变更）', () => {
  test('默认 = 60s 默认 / 300s 上限；24h 绝对上限', () => {
    expect(normalizeShellTimeoutPolicy(undefined)).toEqual({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 300_000,
    });
    expect(DEFAULT_SHELL_COMMAND_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_SHELL_TIMEOUT_CAP_MS).toBe(300_000);
    expect(ABSOLUTE_SHELL_TIMEOUT_CAP_MS).toBe(86_400_000);
  });

  test('数字/对象/越界/非法值归一化', () => {
    expect(normalizeShellTimeoutPolicy(1_800_000).maxTimeoutMs).toBe(1_800_000);
    expect(
      normalizeShellTimeoutPolicy({
        maxTimeoutMs: 1_800_000,
        defaultTimeoutMs: 90_000,
      })
    ).toEqual({ defaultTimeoutMs: 90_000, maxTimeoutMs: 1_800_000 });
    // 绝对上限封顶
    expect(normalizeShellTimeoutPolicy(999_999_999).maxTimeoutMs).toBe(
      ABSOLUTE_SHELL_TIMEOUT_CAP_MS
    );
    // 下限兜底 + default 不得大于 max
    expect(
      normalizeShellTimeoutPolicy({
        maxTimeoutMs: 5,
        defaultTimeoutMs: 999_999,
      })
    ).toEqual({ defaultTimeoutMs: 1_000, maxTimeoutMs: 1_000 });
    // 非法值回落默认
    expect(normalizeShellTimeoutPolicy('bad')).toEqual({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 300_000,
    });
  });
});

describe('shellTimeoutPolicy：配置读取与有效超时计算', () => {
  let prevSetting: unknown;
  beforeEach(() => {
    prevSetting = configManager.getConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
  });
  afterEach(() => {
    if (prevSetting === undefined) {
      configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    } else {
      configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, prevSetting);
    }
  });

  test('settings.shellTimeout 覆盖策略；未配置回落默认', () => {
    configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    expect(resolveShellTimeoutPolicy()).toEqual({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 300_000,
    });
    configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, {
      maxTimeoutMs: 1_800_000,
      defaultTimeoutMs: 120_000,
    });
    expect(resolveShellTimeoutPolicy()).toEqual({
      defaultTimeoutMs: 120_000,
      maxTimeoutMs: 1_800_000,
    });
  });

  test('有效超时 = min(自报 + 余量, 宿主上限)；shell/code_run 与 agent 各有预算', () => {
    configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    // 默认上限 300s：600s 自报被宿主上限封顶
    expect(resolveEffectiveToolTimeoutMs('bash', { timeout: 600_000 })).toBe(
      300_000
    );
    expect(
      resolveEffectiveToolTimeoutMs('powershell', { timeout: 600_000 })
    ).toBe(300_000);
    expect(
      resolveEffectiveToolTimeoutMs('code_run', { timeoutMs: 600_000 })
    ).toBe(300_000);
    // 普通值：自报 + 余量
    expect(resolveEffectiveToolTimeoutMs('bash', { timeout: 60_000 })).toBe(
      60_000 + SHELL_TIMEOUT_GRACE_MS
    );
    // #2935：agent 独立预算（默认 600s），外层包装器 = 引擎预算 + 余量（保证不早于引擎自身超时）
    expect(
      resolveEffectiveToolTimeoutMs('agent', { timeout: 600_000 })
    ).toBe(DEFAULT_AGENT_TOOL_TIMEOUT_MS + SHELL_TIMEOUT_GRACE_MS);
    expect(
      resolveEffectiveToolTimeoutMs('agent', { timeoutMs: 120_000 })
    ).toBe(120_000 + SHELL_TIMEOUT_GRACE_MS);
    // B5：预算顶格时外层仍必须晚于引擎（引擎上限预留 grace，外层 = 绝对上限）
    expect(
      resolveEffectiveToolTimeoutMs('agent', { timeoutMs: 999_999_999 })
    ).toBe(ABSOLUTE_SHELL_TIMEOUT_CAP_MS);
    expect(resolveAgentToolTimeoutMs(999_999_999)).toBe(
      ABSOLUTE_SHELL_TIMEOUT_CAP_MS - SHELL_TIMEOUT_GRACE_MS
    );
    // 非 shell/code_run / agent 工具 / 未自报 / 非法值 ⇒ undefined
    expect(
      resolveEffectiveToolTimeoutMs('writer', { timeout: 60_000 })
    ).toBeUndefined();
    expect(resolveEffectiveToolTimeoutMs('bash', {})).toBeUndefined();
    expect(
      resolveEffectiveToolTimeoutMs('bash', { timeout: -1 })
    ).toBeUndefined();
    expect(resolveEffectiveToolTimeoutMs('bash', null)).toBeUndefined();

    // 调大宿主上限后：600s 自报按 自报+余量 生效
    configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, {
      maxTimeoutMs: 1_800_000,
    });
    expect(resolveEffectiveToolTimeoutMs('bash', { timeout: 600_000 })).toBe(
      600_000 + SHELL_TIMEOUT_GRACE_MS
    );
    expect(
      resolveEffectiveToolTimeoutMs('code_run', { timeoutMs: 600_000 })
    ).toBe(600_000 + SHELL_TIMEOUT_GRACE_MS);
  });

  test('#2935 agent 预算解析：入参 > settings.agentTimeoutMs > env > 600s，并夹在 [1s, 24h]', () => {
    const prevSetting = configManager.getConfigValue(
      AGENT_TIMEOUT_SETTINGS_KEY
    );
    const prevEnv = process.env[AGENT_TOOL_TIMEOUT_ENV];
    try {
      configManager.deleteConfigValue(AGENT_TIMEOUT_SETTINGS_KEY);
      delete process.env[AGENT_TOOL_TIMEOUT_ENV];
      expect(resolveAgentToolTimeoutMs()).toBe(DEFAULT_AGENT_TOOL_TIMEOUT_MS);

      configManager.setConfigValue(AGENT_TIMEOUT_SETTINGS_KEY, 90_000);
      expect(resolveAgentToolTimeoutMs()).toBe(90_000);
      expect(resolveAgentToolTimeoutMs(120_000)).toBe(120_000);

      // 低于下限 / 高于上限 / 非法值：夹紧或回落默认
      expect(resolveAgentToolTimeoutMs(10)).toBe(1_000);
      expect(resolveAgentToolTimeoutMs(999_999_999)).toBe(
        ABSOLUTE_SHELL_TIMEOUT_CAP_MS - SHELL_TIMEOUT_GRACE_MS
      );
      expect(resolveAgentToolTimeoutMs('abc')).toBe(90_000);
    } finally {
      if (prevSetting === undefined) {
        configManager.deleteConfigValue(AGENT_TIMEOUT_SETTINGS_KEY);
      } else {
        configManager.setConfigValue(AGENT_TIMEOUT_SETTINGS_KEY, prevSetting);
      }
      if (prevEnv === undefined) delete process.env[AGENT_TOOL_TIMEOUT_ENV];
      else process.env[AGENT_TOOL_TIMEOUT_ENV] = prevEnv;
    }
  });

  test('validateShellTimeoutRequest：超限给可行动错误；调大上限后通过', () => {
    configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    const err = validateShellTimeoutRequest(600_000);
    expect(err).toContain('超过宿主上限 300000ms');
    expect(err).toContain('settings.shellTimeout.maxTimeoutMs');

    expect(validateShellTimeoutRequest(60_000)).toBeUndefined();
    expect(validateShellTimeoutRequest(600_000, 1_800_000)).toBeUndefined();
    configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, {
      maxTimeoutMs: 1_800_000,
    });
    expect(validateShellTimeoutRequest(600_000)).toBeUndefined();
  });

  test('统一超时文案包含调大 timeout / 后台任务工具 / 避免短 sleep 轮询', () => {
    const text = formatShellTimeoutError(60_000);
    expect(text).toContain('Command timed out（60000ms）');
    expect(text).toContain('调大 timeout');
    expect(text).toContain('task_list');
    expect(text).toContain('task_output');
    expect(text).toContain('sleep');
    expect(timeoutRemediationHint()).toContain('task_list');
  });
});

describe('工具入口：默认宿主上限下超上限快速拒绝', () => {
  let prevSetting: unknown;
  beforeEach(() => {
    prevSetting = configManager.getConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
  });
  afterEach(() => {
    if (prevSetting === undefined) {
      configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    } else {
      configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, prevSetting);
    }
  });

  test('BashTool：timeout=600000 > 默认宿主上限 300000 ⇒ 执行前拒绝', async () => {
    const tool = new BashTool();
    const result = await tool.execute(
      { command: 'echo ok', timeout: 600_000 },
      { sessionId: 'sess-timeout-policy' } as ToolUseContext
    );
    expect(result.error).toContain('超过宿主上限 300000ms');
    expect(result.failureKind).toBe('tool_error');
  });

  test('PowerShellTool：timeout=600000 > 默认宿主上限 300000 ⇒ 执行前拒绝', async () => {
    const tool = new PowerShellTool();
    const result = await tool.execute(
      { command: 'Write-Output ok', timeout: 600_000 },
      { sessionId: 'sess-timeout-policy' } as ToolUseContext
    );
    expect(result.error).toContain('超过宿主上限 300000ms');
    expect(result.failureKind).toBe('tool_error');
    // schema 层已放开到绝对上限（不再是 300000 直接校验失败）
    expect(
      tool.validateInput({ command: 'Write-Output ok', timeout: 600_000 })
        .result
    ).toBe(true);
  });
});

describe('withToolTimeout：宿主硬上限强制生效 + shell 超时附替代建议', () => {
  let prevSetting: unknown;
  let prevEnv: string | undefined;
  beforeEach(() => {
    prevSetting = configManager.getConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    prevEnv = process.env.TOOL_EXEC_TIMEOUT_MS;
    delete process.env.TOOL_EXEC_TIMEOUT_MS;
  });
  afterEach(() => {
    if (prevSetting === undefined) {
      configManager.deleteConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
    } else {
      configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, prevSetting);
    }
    if (prevEnv === undefined) delete process.env.TOOL_EXEC_TIMEOUT_MS;
    else process.env.TOOL_EXEC_TIMEOUT_MS = prevEnv;
  });

  test('显式 timeout 超过宿主上限 ⇒ 被策略上限截断（绝对不越界）', async () => {
    configManager.setConfigValue(SHELL_TIMEOUT_SETTINGS_KEY, {
      maxTimeoutMs: 1_000,
    });
    const started = Date.now();
    const result = await withToolTimeout(
      () => new Promise(() => {}),
      { id: 't-clamp', name: 'bash', arguments: { timeout: 600_000 } },
      60_000
    );
    const elapsed = Date.now() - started;
    expect(result.error).toContain('1000ms');
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(4_000);
  });

  test('shell 超时错误附可行动替代建议', async () => {
    const result = await withToolTimeout(
      () => new Promise(() => {}),
      { id: 't-hint', name: 'bash', arguments: {} },
      20
    );
    expect(result.error).toContain('工具执行超时');
    expect(result.error).toContain('task_list');
    expect(result.error).toContain('sleep');
    expect(result.failureKind).toBe('tool_error');
  });
});
