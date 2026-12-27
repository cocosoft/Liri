/**
 * GitHub #658：ColdStorage 与 dreamResume 路径跨进程写锁。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ColdStorage } from '@modules/dream/ColdStorage';
import {
  loadDreamResumeState,
  saveDreamResumeState,
  type DreamResumeState,
} from '@modules/dream/dreamResume';
import { acquireMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeState(): DreamResumeState {
  return {
    cycleId: 'c1',
    source: 'manual',
    savedAt: Date.now(),
    startedAt: Date.now() - 1000,
    snapshotTime: Date.now(),
    completedStages: ['generate'],
    sessionsScanned: 0,
    sessionsProcessed: 0,
    knowledgeFilesProcessed: 0,
    memoriesCreated: 0,
    memoriesRefined: 0,
    knowledgeFilesUpdated: 0,
    soulUpdated: false,
    userProfileUpdated: false,
    soulConflicts: 0,
    userConflicts: 0,
    processedSessionIds: [],
    processedKnowledgeFiles: [],
    insights: [],
    personalityAnalysis: '{}',
    soulContent: '',
    userContent: '',
    knowledgeFiles: [],
  };
}

describe('冷存储与续跑档写锁（#658）', () => {
  it('ColdStorage.archive 持锁期间等待，释放后完成且锁清除', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-cold-lock-'));
    dirs.push(dir);
    const storage = new ColdStorage(join(dir, 'cold_memories.json'));
    const lock = await acquireMemoryWriteLock(dir);
    const now = new Date();
    let done = false;
    const pending = storage
      .archive({
        id: 'm1',
        content: 'cold lock',
        metadata: {},
        createdAt: now,
        updatedAt: now,
      })
      .then(() => {
        done = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(done).toBe(false);
    await lock.release();
    await pending;
    expect(done).toBe(true);
    expect(await storage.getArchivedIds()).toEqual(new Set(['m1']));
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });

  it('save/loadDreamResumeState 持锁期间等待，释放后保存与消费', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-resume-lock-'));
    dirs.push(dir);
    const state = makeState();

    const saveLock = await acquireMemoryWriteLock(dir);
    let saveDone = false;
    const saving = saveDreamResumeState(state, { dir }).then(() => {
      saveDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(saveDone).toBe(false);
    await saveLock.release();
    await saving;
    expect(saveDone).toBe(true);
    expect(existsSync(join(dir, 'resume_state.json'))).toBe(true);

    const loadLock = await acquireMemoryWriteLock(dir);
    let loadDone = false;
    const loading = loadDreamResumeState({ dir }).then((value) => {
      loadDone = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(loadDone).toBe(false);
    await loadLock.release();
    const loaded = await loading;
    expect(loaded?.cycleId).toBe('c1');
    expect(loadDone).toBe(true);
    expect(existsSync(join(dir, 'resume_state.json'))).toBe(false);
    expect(existsSync(join(dir, '.memory-write.lock'))).toBe(false);
  });
});
