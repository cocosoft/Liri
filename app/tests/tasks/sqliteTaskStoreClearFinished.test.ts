/**
 * clearFinishedStates 终态口径回归（issue #2566）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { SqliteTaskStore } from '../../src/tasks/db/SqliteTaskStore';
import { TaskType, type TaskState } from '../../src/tasks/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响断言
    }
  }
});

function makeState(id: string, status: TaskStatus): TaskState {
  return {
    id,
    type: TaskType.LOCAL_AGENT,
    status,
    description: id,
    startTime: 1,
    toolUseCount: 0,
    tokenCount: 0,
    outputFile: '',
    outputOffset: 0,
    notified: false,
  };
}

describe('SqliteTaskStore.clearFinishedStates（issue #2566）', () => {
  it('清除全部终态（含 lost），保留非终态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-task-clear-'));
    dirs.push(dir);
    const store = new SqliteTaskStore(join(dir, 'tasks.db'));
    await store.init();
    try {
      const states: TaskState[] = [
        makeState('done', TaskStatus.COMPLETED),
        makeState('failed', TaskStatus.FAILED),
        makeState('killed', TaskStatus.KILLED),
        makeState('lost', TaskStatus.LOST),
        makeState('pending', TaskStatus.PENDING),
        makeState('running', TaskStatus.RUNNING),
        makeState('blocked', TaskStatus.BLOCKED),
      ];
      await store.saveTaskStates(states);

      await store.clearFinishedStates();

      const remaining = (await store.loadTaskStates())
        .map((state) => state.id)
        .sort();
      expect(remaining).toEqual(['blocked', 'pending', 'running']);
    } finally {
      await store.close();
    }
  });
});
