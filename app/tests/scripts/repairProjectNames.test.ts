// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #22：存量项目名修复脚本回归（预演只读 / 应用修复 / 备份审计 / 幂等）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isMalformedProjectName,
  repairProjectNames,
} from '../../scripts/repair-project-names';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fixture(
  projects: Record<string, { name: string; createdAt: string }>
): string {
  const root = mkdtempSync(join(tmpdir(), 'liri-project-names-'));
  dirs.push(root);
  for (const [id, data] of Object.entries(projects)) {
    const dir = join(root, 'projects', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        id,
        name: data.name,
        createdAt: data.createdAt,
        workspaceId: 'default',
      }),
      'utf-8'
    );
  }
  return root;
}

describe('isMalformedProjectName', () => {
  test('仅明显损坏名称命中（正常长名称不命中）', () => {
    expect(isMalformedProjectName('请阅读【https://chat.deepseek.com/')).toBe(
      true
    );
    expect(isMalformedProjectName('<system-info> 压缩摘要')).toBe(true);
    expect(isMalformedProjectName('项目\\')).toBe(true);
    expect(isMalformedProjectName('E:\\PY\\Documents\\PY_APP\\')).toBe(true);
    expect(isMalformedProjectName('Liri技术报告')).toBe(false);
    expect(isMalformedProjectName('很长的正常项目名称'.repeat(5))).toBe(false);
  });
});

describe('repairProjectNames', () => {
  const bad = {
    p1: {
      name: '请阅读【https://chat.deepseek.com/',
      createdAt: '2026-10-30T06:00:00.000Z',
    },
    p2: {
      name: '<system-info> 早期对话摘要**截断',
      createdAt: '2026-10-30T06:00:00.000Z',
    },
    p3: { name: '【E:\\PY\\Documents\\CODES\\PY_APP\\', createdAt: 'bad-date' },
  };

  test('预演只读，不改文件', () => {
    const root = fixture(bad);
    const res = repairProjectNames({ dataRoot: root });
    expect(res.changes).toHaveLength(3);
    expect(res.applied).toBe(0);
    expect(res.backupDir).toBeUndefined();
    const raw = JSON.parse(
      readFileSync(join(root, 'projects', 'p1', 'project.json'), 'utf-8')
    ) as { name: string };
    expect(raw.name).toBe(bad.p1.name);
  });

  test('应用只改 name，保留 id/关联字段，写备份 + audit，二次运行幂等', () => {
    const root = fixture({
      ...bad,
      good: { name: 'Liri技术报告', createdAt: '2026-10-30T06:00:00.000Z' },
    });
    const res = repairProjectNames({
      dataRoot: root,
      apply: true,
      now: new Date('2026-12-21T00:00:00.000Z'),
    });
    expect(res.applied).toBe(3);
    expect(res.backupDir).toBeTruthy();
    expect(existsSync(join(res.backupDir!, 'audit.jsonl'))).toBe(true);
    expect(existsSync(join(res.backupDir!, 'p1', 'project.json'))).toBe(true);

    const fixed = JSON.parse(
      readFileSync(join(root, 'projects', 'p1', 'project.json'), 'utf-8')
    ) as { id: string; name: string; workspaceId: string; createdAt: string };
    expect(fixed.id).toBe('p1');
    expect(fixed.workspaceId).toBe('default');
    expect(fixed.createdAt).toBe(bad.p1.createdAt);
    expect(fixed.name).not.toContain('【');

    const good = JSON.parse(
      readFileSync(join(root, 'projects', 'good', 'project.json'), 'utf-8')
    ) as { name: string };
    expect(good.name).toBe('Liri技术报告');

    const again = repairProjectNames({ dataRoot: root, apply: true });
    expect(again.changes).toHaveLength(0);
  });
});
