/**
 * 修复回归（2026-11-25）：`listSessionsTouchedSince` 必须扫描**会话目录**而非把目录当文件读。
 *
 * 原实现 `readFile(resolveSessionsDir())` 恒抛错 ⇒ 恒 `[]` ⇒ AutoDream `minSessions` 门槛
 * 永不满足（自动梦永久空转，仅 manual `force` 可达）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { listSessionsTouchedSince } from '@openliri/infra/chronos/autoDream/ConsolidationLock';

const kernelRoot = () => join(resolveDataDir(), 'session-kernel');
const createdDirs: string[] = [];

function makeDir(dir: string, files: string[] = []): string {
  mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  for (const file of files) {
    writeFileSync(join(dir, file), '{}', 'utf-8');
  }
  return dir;
}

function makeSessionDir(sessionId: string, files: string[]): string {
  return makeDir(
    join(kernelRoot(), `s_${encodeURIComponent(sessionId)}`),
    files
  );
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('listSessionsTouchedSince（内核会话目录扫描）', () => {
  it('按内核会话文件 mtime 筛选；跳过 .trash/空目录', async () => {
    const now = Date.now();
    const old = new Date(now - 3_600_000);

    const freshDir = makeSessionDir('sess_new', ['events.v2.jsonl']);
    const freshDir2 = makeSessionDir('sess_new2', ['format.json']);
    const oldDir = makeSessionDir('sess_old', ['format.json']);
    makeSessionDir('sess_empty', []);
    makeDir(join(kernelRoot(), '.trash'), ['gone']);

    utimesSync(join(oldDir, 'format.json'), old, old);
    // 新会话显式设为"现在"，避免文件系统时间粒度导致边界抖动
    utimesSync(join(freshDir, 'events.v2.jsonl'), new Date(now), new Date(now));
    utimesSync(join(freshDir2, 'format.json'), new Date(now), new Date(now));

    const ids = await listSessionsTouchedSince(now - 60_000);

    expect(ids).toContain('sess_new');
    expect(ids).toContain('sess_new2');
    expect(ids).not.toContain('sess_old');
    expect(ids).not.toContain('sess_empty');
    expect(ids).not.toContain('.trash');
    // 排序稳定（便于 AutoDream 门槛/日志复算）
    expect(ids).toEqual([...ids].sort());
  });
});
