// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R-09（2026-12-05，事故 `session_mxa7h10r0a91d1ba17`）：控制面文件版本化快照与恢复。
 *
 * 锁四件事：
 *  ① 只备份存在的控制面文件；
 *  ② 内容不变不重复复制（去重）；
 *  ③ 每文件保留 N 份（旧份清理）；
 *  ④ 恢复前先给当前文件留快照，且拒绝备份目录之外的路径。
 */

import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listControlPlaneSnapshots,
  restoreControlPlaneSnapshot,
  snapshotControlPlaneFiles,
} from '@openliri/infra/environment/controlPlaneBackup';

let home: string;
let backupsDir: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'control-plane-backup-home-'));
  backupsDir = join(home, 'backups', 'control-plane');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, '.env'), 'A=1', 'utf8');
  await writeFile(join(home, 'config.json'), '{"a":1}', 'utf8');
});

describe('R-09 控制面快照', () => {
  it('只备份存在的文件；缺失项记入 missing', async () => {
    const result = await snapshotControlPlaneFiles({ home, backupsDir });
    expect(result.captured.map((item) => item.file).sort()).toEqual([
      '.env',
      'config.json',
    ]);
    expect(result.missing).toContain('credentials.json');
    const names = readdirSync(backupsDir);
    expect(names.some((name) => name.startsWith('.env.'))).toBe(true);
    expect(names.some((name) => name.startsWith('config.json.'))).toBe(true);
  });

  it('内容不变 ⇒ 不重复复制；内容变化 ⇒ 新增一份', async () => {
    await snapshotControlPlaneFiles({ home, backupsDir });
    const second = await snapshotControlPlaneFiles({ home, backupsDir });
    expect(second.captured).toEqual([]);
    expect(second.unchanged.sort()).toEqual(['.env', 'config.json']);

    await writeFile(join(home, '.env'), 'A=2', 'utf8');
    const third = await snapshotControlPlaneFiles({ home, backupsDir });
    expect(third.captured.map((item) => item.file)).toEqual(['.env']);
  });

  it('跨进程去重：磁盘上最新快照内容相同 ⇒ 不重复复制', async () => {
    await mkdir(backupsDir, { recursive: true });
    await writeFile(
      join(backupsDir, '.env.20260101T000000000Z.bak'),
      'A=1',
      'utf8'
    );
    const result = await snapshotControlPlaneFiles({ home, backupsDir });
    expect(result.captured.map((item) => item.file)).not.toContain('.env');
    expect(result.unchanged).toContain('.env');
  });

  it('按保留份数清理旧快照', async () => {
    for (const version of ['1', '2', '3']) {
      await writeFile(join(home, '.env'), `A=${version}`, 'utf8');
      await snapshotControlPlaneFiles({ home, backupsDir, retention: 2 });
      // 文件名时间戳精度到毫秒 ⇒ 人为隔开，保证顺序稳定
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const snapshots = (
      await listControlPlaneSnapshots({ home, backupsDir })
    ).find((item) => item.file === '.env')!.snapshots;
    expect(snapshots).toHaveLength(2);
  });

  it('恢复指定快照：内容回滚，且恢复前为当前文件留快照', async () => {
    await writeFile(join(home, '.env'), 'ORIGINAL=1', 'utf8');
    const first = await snapshotControlPlaneFiles({ home, backupsDir });
    const original = first.captured.find((item) => item.file === '.env')!;

    await writeFile(join(home, '.env'), 'BROKEN=x', 'utf8');
    // 清掉进程内去重记录的影响：直接恢复时模块会先抓当前文件快照
    const restored = await restoreControlPlaneSnapshot('.env', original.path, {
      home,
      backupsDir,
    });

    expect(restored.ok).toBe(true);
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe('ORIGINAL=1');
    expect(restored.preRestoreSnapshot).toBeTruthy();
  });

  it('同一毫秒内的两次快照互不覆盖（独占创建 + 时间戳顺延）', async () => {
    const fixed = Date.parse('2026-01-01T00:00:00.000Z');
    const realNow = Date.now;
    Date.now = () => fixed;
    try {
      await snapshotControlPlaneFiles({ home, backupsDir });
      await writeFile(join(home, '.env'), 'A=9', 'utf8');
      await snapshotControlPlaneFiles({ home, backupsDir });
    } finally {
      Date.now = realNow;
    }

    const snapshots = readdirSync(backupsDir)
      .filter((name) => name.startsWith('.env.'))
      .sort();
    expect(snapshots).toHaveLength(2);
    // 字典序 = 时间序：先写的旧内容在前
    expect(readFileSync(join(backupsDir, snapshots[0]!), 'utf8')).toBe('A=1');
    expect(readFileSync(join(backupsDir, snapshots[1]!), 'utf8')).toBe('A=9');
  });

  it('拒绝备份目录之外的快照路径', async () => {
    const outside = join(home, 'outside.bak');
    await writeFile(outside, 'x', 'utf8');
    const result = await restoreControlPlaneSnapshot('.env', outside, {
      home,
      backupsDir,
    });
    expect(result.ok).toBe(false);
  });
});
