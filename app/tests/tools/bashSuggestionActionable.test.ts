// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * INV-EC-A4（B6，2026-12-06）：**拦截可行动** —— 拒绝必须给出可照抄的替代写法，
 * 且该写法真能通过同一道门（否则模型会按提示重试、再次被拦）。
 *
 * 本用例锁定「批处理循环被白名单拦」时的具体建议：
 * 从拦截文案中提取 `` `git ls-files …` `` 的等价写法，逐条用**同一判定函数**
 * （`checkWhitelistAndSandbox`，已批准视角）重放，必须全部放行。
 */
import { describe, expect, it } from 'bun:test';

import { checkWhitelistAndSandbox } from '@openliri/tool-runtime/bash/bashSecurityGate';
import { standardizeCommand } from '@openliri/tool-runtime/bash/commandNormalization';

function runGate(command: string) {
  const std = standardizeCommand(command);
  return checkWhitelistAndSandbox(command, std, {
    bypassAsk: true,
    approvalScope: { platform: process.platform, cwd: process.cwd() },
    approvalSnapshot: {
      originalCommand: command,
      normalizedCommand: std.normalized,
      rewrites: std.rewrites,
    },
  });
}

describe('INV-EC-A4：拦截提示的替代写法必须真能通过', () => {
  it('批处理循环被拦 ⇒ 文案给出的 `git ls-files …` 等价写法可照抄且通过同一门', () => {
    const blocked = 'for %d in (app client) do @git ls-files %d';
    const block = runGate(blocked);

    expect(block).not.toBeNull();
    const message = String(block?.error ?? '');
    expect(message).toContain('可照抄的替代写法');

    const suggestions = [...message.matchAll(/`(git ls-files[^`]+)`/g)].map(
      (match) => match[1].trim()
    );
    expect(suggestions.length).toBeGreaterThan(0);

    for (const suggestion of suggestions) {
      expect({ suggestion, blocked: runGate(suggestion) }).toEqual({
        suggestion,
        blocked: null,
      });
    }
  });
});
