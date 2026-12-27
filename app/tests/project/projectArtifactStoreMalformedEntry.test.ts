import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectArtifactStore } from '@modules/project/ProjectArtifactStore';

const root = join(
  tmpdir(),
  `artifact-malformed-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ProjectArtifactStore — 坏元素过滤', () => {
  it('忽略 null/空对象/非法 kind，并允许继续 save', () => {
    const storeDir = join(root, 'store');
    const projectId = 'p-art-malformed';
    const projectDir = join(storeDir, projectId);
    mkdirSync(projectDir, { recursive: true });
    const valid = {
      id: 'a1',
      projectId,
      kind: 'output',
      title: 'ok',
      content: 'c',
      createdAt: '2026-12-27T00:00:00.000Z',
    };
    writeFileSync(
      join(projectDir, 'artifacts.json'),
      JSON.stringify([
        null,
        {},
        {
          id: 'bad',
          projectId,
          kind: 'weird',
          title: 't',
          content: 'c',
          createdAt: '2026-12-27T00:00:00.000Z',
        },
        valid,
      ]),
      'utf8'
    );

    const store = new ProjectArtifactStore(storeDir);
    expect(store.list(projectId, 'output').map((a) => a.id)).toEqual(['a1']);

    store.save({
      id: 'a2',
      projectId,
      kind: 'output',
      title: 'new',
      content: 'c2',
      createdAt: '2026-12-27T00:00:01.000Z',
    });
    expect(store.list(projectId, 'output').map((a) => a.id)).toEqual([
      'a1',
      'a2',
    ]);
  });
});
