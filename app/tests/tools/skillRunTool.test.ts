// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 2026-12-08（P2）：skill_run 工具回归。
 *
 * 锁四件事：
 * ① 环境变量白名单（不继承宿主敏感变量）；
 * ② 开关关闭 / 包不存在 ⇒ 结构化失败（不执行）；
 * ③ 子进程输出捕获与非零退出码；
 * ④ 超时强杀。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SkillRunTool,
  buildSkillRunEnv,
  runPlannedProcess,
} from '../../src/tools/SkillRunTool/SkillRunTool';
import type { ExecutableSkillPacksResult } from '@modules/skills';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ReplSandboxPlan } from '@openliri/tool-code';

const ENV_KEY = 'FEATURE_EXECUTABLE_SKILLS';
const ORIGINAL_ENV = process.env[ENV_KEY];

function context(): ToolUseContext {
  return {
    sessionId: 'skill-run-test',
    toolUseId: 'skill-run-1',
    abortController: new AbortController(),
  } as unknown as ToolUseContext;
}

function plan(command: string, args: string[]): ReplSandboxPlan {
  return {
    command,
    args,
    env: { PATH: process.env.PATH },
    mode: 'none',
    reason: 'test',
  };
}

function packsWith(root: string): ExecutableSkillPacksResult {
  return {
    enabled: true,
    invalid: [],
    packs: [
      {
        name: 'demo',
        version: '1.0.0',
        description: 'demo',
        entry: join(root, 'main.js'),
        permissions: [],
        assets: [],
        runtime: 'node',
        rootPath: root,
        sensitive: false,
      },
    ],
  };
}

afterEach(() => {
  if (ORIGINAL_ENV === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = ORIGINAL_ENV;
  }
});

describe('skill_run 环境与执行', () => {
  it('环境变量白名单：不继承宿主敏感变量', () => {
    process.env.LIRI_TEST_SECRET = 'should-not-leak';
    try {
      const env = buildSkillRunEnv('demo', '/tmp/demo', { a: 1 });
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.LIRI_TEST_SECRET).toBeUndefined();
      expect(env.LIRI_SKILL_NAME).toBe('demo');
      expect(env.LIRI_SKILL_ROOT).toBe('/tmp/demo');
      expect(env.LIRI_SKILL_ARGS).toBe('{"a":1}');
    } finally {
      delete process.env.LIRI_TEST_SECRET;
    }
  });

  it('开关关闭 ⇒ env_unavailable，且不执行', async () => {
    delete process.env[ENV_KEY];
    const root = mkdtempSync(join(tmpdir(), 'skill-run-off-'));
    try {
      const tool = new SkillRunTool(() => packsWith(root));
      const result = await tool.execute({ name: 'demo' }, context());
      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
      expect(result.failureKind).toBe('env_unavailable');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('包不存在 ⇒ not_found', async () => {
    process.env[ENV_KEY] = 'true';
    const root = mkdtempSync(join(tmpdir(), 'skill-run-missing-'));
    try {
      const tool = new SkillRunTool(() => packsWith(root));
      const result = await tool.execute({ name: 'nope' }, context());
      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
      expect(result.failureKind).toBe('not_found');
      expect(String(result.error)).toContain('demo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('子进程：捕获输出、保留非零退出码', async () => {
    const outcome = await runPlannedProcess(
      plan(process.execPath, ['-e', 'console.log("hello"); process.exit(3)']),
      process.cwd(),
      10_000
    );
    expect(outcome.stdout).toContain('hello');
    expect(outcome.exitCode).toBe(3);
    expect(outcome.timedOut).toBe(false);
  });

  it('超时 ⇒ 标记 timedOut 并强杀', async () => {
    const outcome = await runPlannedProcess(
      plan(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']),
      process.cwd(),
      300
    );
    expect(outcome.timedOut).toBe(true);
  });
});
