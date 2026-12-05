/**
 * P2-1（2026-12-05）：进程外子代理的 spawn cwd 验收。
 *
 * 判据（报告 §7.9）：
 * 1. 配置含 `cwd` ⇒ 原样使用；
 * 2. 缺省 ⇒ 回落 `resolveProjectRoot()`，不取进程 cwd。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { ProcessSubAgent } from '@modules/subagent/types/ProcessSubAgent';
import {
  SubAgentType,
  type ProcessSubAgentConfig,
} from '@modules/subagent/types/SubAgent';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChild extends EventEmitter {
  pid = 4242;
  connected = true;
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

function buildAgent(config: Partial<ProcessSubAgentConfig>) {
  let call: SpawnCall | undefined;
  const child = new FakeChild();
  const agent = new ProcessSubAgent(
    {
      id: 'sa-test',
      name: 'worker',
      type: SubAgentType.PROCESS,
      executable: process.execPath,
      args: [],
      ...config,
    },
    {
      spawnFn: (command, args, options) => {
        call = { command, args, options };
        return child as unknown as ChildProcess;
      },
    }
  );
  return { agent, getCall: () => call };
}

describe('P2-1：ProcessSubAgent 的 spawn cwd', () => {
  it('配置 cwd 优先', async () => {
    const dir = makeTempDir('liri-subagent-cwd-');
    const { agent, getCall } = buildAgent({ cwd: dir });

    await agent.start();
    try {
      expect(getCall()?.options.cwd).toBe(dir);
    } finally {
      await agent.stop();
    }
  });

  it('缺省回落 resolveProjectRoot()（LIRI_PROJECT_DIR）', async () => {
    const dir = makeTempDir('liri-subagent-fallback-');
    const previous = process.env.LIRI_PROJECT_DIR;
    process.env.LIRI_PROJECT_DIR = dir;
    const { agent, getCall } = buildAgent({});
    try {
      await agent.start();
      expect(getCall()?.options.cwd).toBe(dir);
    } finally {
      await agent.stop();
      if (previous === undefined) delete process.env.LIRI_PROJECT_DIR;
      else process.env.LIRI_PROJECT_DIR = previous;
    }
  });

  it('环境变量合并子代理标识与配置 env', async () => {
    const { agent, getCall } = buildAgent({
      cwd: makeTempDir('liri-subagent-env-'),
      env: { CUSTOM_FLAG: 'on' },
    });

    await agent.start();
    try {
      const env = getCall()?.options.env as Record<string, string>;
      expect(env['SUBAGENT_ID']).toBe('sa-test');
      expect(env['SUBAGENT_NAME']).toBe('worker');
      expect(env['CUSTOM_FLAG']).toBe('on');
    } finally {
      await agent.stop();
    }
  });
});

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});
