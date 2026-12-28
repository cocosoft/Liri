import { describe, it, expect, afterAll } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectArtifactStore } from '@modules/project/ProjectArtifactStore';
import { RequirementTracker } from '@modules/project/RequirementTracker';

const root = join(
  tmpdir(),
  `project-corrupt-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

function corruptBackups(dir: string, baseName: string): string[] {
  return readdirSync(dir).filter(
    (f) => f.startsWith(`${baseName}.corrupt-`) && f.endsWith('.bak')
  );
}

describe('ProjectArtifactStore — 损坏 JSON 备份与非数组形状容错', () => {
  it('非法 JSON 保存前备份原始字节', () => {
    const storeDir = join(root, 'artifacts-store-1');
    const projectId = 'p-art-corrupt';
    const projectDir = join(storeDir, projectId);
    mkdirSync(projectDir, { recursive: true });
    const artifactsPath = join(projectDir, 'artifacts.json');
    writeFileSync(artifactsPath, '{broken', 'utf8');

    const store = new ProjectArtifactStore(storeDir);
    store.save({
      id: 'a-new',
      projectId,
      kind: 'output',
      title: '新成果',
      content: '内容',
      createdAt: new Date().toISOString(),
    });

    const backups = corruptBackups(projectDir, 'artifacts.json');
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(projectDir, backups[0]), 'utf8')).toBe('{broken');
    expect(store.list(projectId).map((a) => a.id)).toEqual(['a-new']);
  });

  it('非数组 JSON 同样视为损坏并备份，不抛错', () => {
    const storeDir = join(root, 'artifacts-store-2');
    const projectId = 'p-art-shape';
    const projectDir = join(storeDir, projectId);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'artifacts.json'),
      '{"not":"array"}',
      'utf8'
    );

    const store = new ProjectArtifactStore(storeDir);
    store.save({
      id: 'a-new',
      projectId,
      kind: 'input',
      title: '新输入',
      content: '内容',
      createdAt: new Date().toISOString(),
    });

    const backups = corruptBackups(projectDir, 'artifacts.json');
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(projectDir, backups[0]), 'utf8')).toBe(
      '{"not":"array"}'
    );
    expect(store.list(projectId).map((a) => a.id)).toEqual(['a-new']);
  });
});

describe('RequirementTracker — 损坏 requirements.json 备份', () => {
  it('注册需求前备份损坏文件原始字节', () => {
    const projectsRoot = join(root, 'req-root');
    const projectId = 'p-req-corrupt';
    const projectDir = join(projectsRoot, projectId);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'requirements.json'), '[broken', 'utf8');

    const tracker = new RequirementTracker(projectId, projectsRoot);
    const req = tracker.register({
      type: 'requirement',
      content: '支持微信支付',
    });

    const backups = corruptBackups(projectDir, 'requirements.json');
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(projectDir, backups[0]), 'utf8')).toBe('[broken');
    expect(tracker.list().map((r) => r.id)).toEqual([req.id]);
    expect(existsSync(join(projectDir, 'requirements.json'))).toBe(true);
  });
});
