/**
 * Dream 跨进程续跑（2026-12-03）
 *
 * 锁定：Generate 后落最小续跑档；读取即删除（consume-once）；
 * 过期 / 损坏 / 形状不合法一律丢弃，不阻断新周期。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

import {
  DREAM_RESUME_FILE,
  DREAM_RESUME_TTL_MS,
  clearDreamResumeState,
  isResumableState,
  loadDreamResumeState,
  saveDreamResumeState,
  type DreamResumeState,
} from '@modules/dream/dreamResume';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dream-resume-'));
  dirs.push(dir);
  return dir;
}

function fixture(overrides: Partial<DreamResumeState> = {}): DreamResumeState {
  return {
    cycleId: 'dream_1',
    source: 'idle',
    savedAt: Date.now(),
    startedAt: Date.now() - 1000,
    snapshotTime: Date.now() - 2000,
    completedStages: ['gather', 'analyze', 'generate'],
    sessionsScanned: 3,
    sessionsProcessed: 2,
    knowledgeFilesProcessed: 1,
    memoriesCreated: 0,
    memoriesRefined: 0,
    knowledgeFilesUpdated: 0,
    soulUpdated: false,
    userProfileUpdated: false,
    soulConflicts: 0,
    userConflicts: 0,
    processedSessionIds: ['s1'],
    processedKnowledgeFiles: ['k1.md'],
    insights: ['扫描到 3 个新会话'],
    personalityAnalysis: '{"soul":{"needsUpdate":false}}',
    soulContent: '# SOUL',
    userContent: '# USER',
    knowledgeFiles: [{ fileName: 'k1.md' }],
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('dreamResume 存取', () => {
  it('保存后可读回，且读取即删除（consume-once）', async () => {
    const dir = tempDir();
    const state = fixture();
    await saveDreamResumeState(state, { dir });

    const loaded = await loadDreamResumeState({ dir });
    expect(loaded).toMatchObject({
      cycleId: 'dream_1',
      completedStages: ['gather', 'analyze', 'generate'],
      personalityAnalysis: state.personalityAnalysis,
    });

    // 已消费 ⇒ 文件不存在，再次读取为空
    expect(existsSync(join(dir, DREAM_RESUME_FILE))).toBe(false);
    expect(await loadDreamResumeState({ dir })).toBeUndefined();
  });

  it('过期续跑档 ⇒ 丢弃', async () => {
    const dir = tempDir();
    await saveDreamResumeState(fixture({ savedAt: 1000 }), { dir });

    const loaded = await loadDreamResumeState({
      dir,
      now: 1000 + DREAM_RESUME_TTL_MS + 1,
    });
    expect(loaded).toBeUndefined();
    expect(existsSync(join(dir, DREAM_RESUME_FILE))).toBe(false);
  });

  it('未完成 Generate / 已完成 Write 的档 ⇒ 不续跑', async () => {
    const dir = tempDir();
    await saveDreamResumeState(
      fixture({ completedStages: ['gather', 'analyze'] }),
      { dir }
    );
    expect(await loadDreamResumeState({ dir })).toBeUndefined();

    await saveDreamResumeState(
      fixture({ completedStages: ['gather', 'analyze', 'generate', 'write'] }),
      { dir }
    );
    expect(await loadDreamResumeState({ dir })).toBeUndefined();
  });

  it('损坏 JSON ⇒ 丢弃且不抛错', async () => {
    const dir = tempDir();
    await writeFile(join(dir, DREAM_RESUME_FILE), '{not json', 'utf-8');

    expect(await loadDreamResumeState({ dir })).toBeUndefined();
    expect(existsSync(join(dir, DREAM_RESUME_FILE))).toBe(false);
  });

  it('文件不存在 / clear 幂等 ⇒ 均不抛错', async () => {
    const dir = tempDir();
    expect(await loadDreamResumeState({ dir })).toBeUndefined();
    await clearDreamResumeState({ dir });
    await clearDreamResumeState({ dir });
  });
});

describe('isResumableState', () => {
  it('包含 generate 且未写 write ⇒ 可续跑', () => {
    expect(isResumableState(fixture())).toBe(true);
  });

  it('缺少 Write/Index 所需字段 ⇒ 拒绝', () => {
    expect(
      isResumableState({ ...fixture(), personalityAnalysis: undefined })
    ).toBe(false);
    expect(isResumableState(null)).toBe(false);
    expect(isResumableState('x')).toBe(false);
  });
});
