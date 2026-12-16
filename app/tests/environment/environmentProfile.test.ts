// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-B：环境能力快照（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 锁住：TTL/版本闸门、探测映射（存在 ≠ 可用）、提示词格式、反向失效与落盘、
 * 以及 `buildEnvironmentHints` 的注入。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ENVIRONMENT_PROFILE_VERSION,
  formatEnvironmentProfileForPrompt,
  getEnvironmentProfile,
  isProfileFresh,
  markCommandUnavailable,
  markEnvironmentLimitation,
  probeEnvironmentProfile,
  resolveEnvironmentProfilePath,
  setEnvironmentProfileForTest,
  startEnvironmentProbe,
  type EnvironmentProfile,
} from '@openliri/infra/environment/environmentProfile';
import { buildEnvironmentHints } from '../../src/ai/prompts/PlatformHints';

const DAY_MS = 24 * 60 * 60 * 1000;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'env-profile-'));
  process.env['LIRI_DATA_DIR'] = dataDir;
  setEnvironmentProfileForTest(null);
});

afterEach(() => {
  setEnvironmentProfileForTest(null);
  delete process.env['LIRI_DATA_DIR'];
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    /* 临时目录清理失败不影响测试结论 */
  }
});

function makeProfile(
  overrides: Partial<EnvironmentProfile> = {}
): EnvironmentProfile {
  return {
    host: 'win32',
    arch: 'x64',
    runner: 'cmd',
    commands: {
      git: { available: true, path: 'C:\\Secret\\git.exe' },
      head: { available: false },
      grep: { available: false },
    },
    probedAt: new Date(Date.now() - 60_000).toISOString(),
    probeVersion: ENVIRONMENT_PROFILE_VERSION,
    source: 'cache',
    ...overrides,
  };
}

describe('isProfileFresh', () => {
  it('TTL 内且版本一致 ⇒ true；过期/版本不符 ⇒ false', () => {
    const now = Date.now();
    const fresh = makeProfile({
      probedAt: new Date(now - 60_000).toISOString(),
    });
    expect(isProfileFresh(fresh, now)).toBe(true);
    expect(
      isProfileFresh(
        makeProfile({ probedAt: new Date(now - DAY_MS - 1).toISOString() }),
        now
      )
    ).toBe(false);
    expect(isProfileFresh(makeProfile({ probeVersion: 2 as never }), now)).toBe(
      false
    );
  });
});

describe('probeEnvironmentProfile', () => {
  it('shell 存在但探针失败 ⇒ 不可用；其余按 lookup 映射', async () => {
    const profile = await probeEnvironmentProfile({
      platform: 'win32',
      arch: 'x64',
      now: Date.parse('2026-12-06T00:00:00.000Z'),
      lookup: (name) =>
        name === 'head'
          ? { available: false }
          : { available: true, path: `C:\\bin\\${name}.exe` },
      shellProbe: (name) => name !== 'bash',
    });

    expect(profile.runner).toBe('cmd');
    expect(profile.commands['git']?.available).toBe(true);
    expect(profile.commands['head']?.available).toBe(false);
    // 存在 ≠ 可用：bash 命中 lookup，但探针失败
    expect(profile.commands['bash']?.available).toBe(false);
    expect(profile.probedAt).toBe('2026-12-06T00:00:00.000Z');
  });
});

describe('formatEnvironmentProfileForPrompt', () => {
  it('列出可用/不可用命令，且不泄露绝对路径', () => {
    const text = formatEnvironmentProfileForPrompt(makeProfile());
    expect(text).toContain('可用命令：git');
    expect(text).toContain('不可用命令：head、grep');
    expect(text).toContain('执行器：cmd');
    expect(text).not.toContain('C:\\Secret');
  });
});

describe('运行期限制记录（P2-1）', () => {
  it('markEnvironmentLimitation ⇒ 内存/磁盘去重记录，提示词注入改道指引', () => {
    setEnvironmentProfileForTest(makeProfile());
    markEnvironmentLimitation('sandbox-write-denied');
    markEnvironmentLimitation('sandbox-write-denied');

    const profile = getEnvironmentProfile();
    expect(profile?.limitations?.map((item) => item.kind)).toEqual([
      'sandbox-write-denied',
    ]);
    const saved = JSON.parse(
      readFileSync(resolveEnvironmentProfilePath(), 'utf8')
    ) as EnvironmentProfile;
    expect(saved.limitations?.map((item) => item.kind)).toEqual([
      'sandbox-write-denied',
    ]);

    const text = formatEnvironmentProfileForPrompt(profile!);
    expect(text).toContain('已观测限制：sandbox-write-denied');
    expect(text).toContain('file_write');
  });

  it('内联代码被拦 ⇒ 提示词给出脚本文件改道', () => {
    setEnvironmentProfileForTest(makeProfile());
    markEnvironmentLimitation('inline-code-blocked');
    const text = formatEnvironmentProfileForPrompt(getEnvironmentProfile()!);
    expect(text).toContain('inline-code-blocked');
    expect(text).toContain('python <file>');
  });
});

describe('反向失效与落盘', () => {
  it('markCommandUnavailable ⇒ 内存与磁盘同时更新', () => {
    setEnvironmentProfileForTest(makeProfile());
    markCommandUnavailable('git');

    expect(getEnvironmentProfile()?.commands['git']?.available).toBe(false);
    const saved = JSON.parse(
      readFileSync(resolveEnvironmentProfilePath(), 'utf8')
    ) as EnvironmentProfile;
    expect(saved.commands['git']?.available).toBe(false);
    expect(saved.commands['head']?.available).toBe(false);
  });

  it('启动探测优先采用新鲜缓存（不重新 spawn）', async () => {
    const cached = makeProfile();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const file = resolveEnvironmentProfilePath();
    mkdirSync(join(dataDir, 'state'), { recursive: true });
    writeFileSync(file, JSON.stringify(cached), 'utf8');

    const profile = await startEnvironmentProbe();
    expect(profile?.source).toBe('cache');
    expect(profile?.probedAt).toBe(cached.probedAt);
  });
});

describe('buildEnvironmentHints 注入', () => {
  it('有快照 ⇒ 注入平台能力快照；无快照 ⇒ 保留静态 Windows 约束', () => {
    setEnvironmentProfileForTest(makeProfile());
    const withProfile = buildEnvironmentHints();
    expect(withProfile).toContain('平台能力快照');
    expect(withProfile).toContain('不可用命令：head、grep');

    setEnvironmentProfileForTest(null);
    const fallback = buildEnvironmentHints();
    if (process.platform === 'win32') {
      expect(fallback).toContain('以下 Unix 命令不可用');
    }
  });
});
