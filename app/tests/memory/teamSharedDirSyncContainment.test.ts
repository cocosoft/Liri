// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #92/#93（共享目录同步部分）：
 * - frontmatter `id` / 冲突清单里的 id 属外部输入，禁止拼出团队目录之外的路径；
 * - 密钥扫描必须覆盖**整个文件原文**（含 frontmatter），不能只看正文。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildTeamConflictCandidates,
  pullTeamMemoriesFromSharedDir,
  pushTeamMemoriesToSharedDir,
  resolveTeamConflict,
} from '@openliri/infra/memory/services/TeamMemorySharedDirSync';

const createdDirs: string[] = [];

/** root/a/{shared,local}：恶意 id `../escaped` 会落到 root/a/escaped.md（仍在 root 内，安全可断言） */
function makeDirs(): {
  root: string;
  parent: string;
  shared: string;
  local: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'team-shared-containment-'));
  createdDirs.push(root);
  const parent = join(root, 'a');
  const shared = join(parent, 'shared');
  const local = join(parent, 'local');
  mkdirSync(shared, { recursive: true });
  mkdirSync(local, { recursive: true });
  return { root, parent, shared, local };
}

function memFile(id: string, content: string, extraFrontmatter = ''): string {
  return [
    '---',
    `id: ${id}`,
    `name: ${id}`,
    'type: decision',
    ...(extraFrontmatter ? [extraFrontmatter] : []),
    '---',
    '',
    content,
    '',
  ].join('\n');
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

const SECRET_TOKEN = 'AKIAIOSFODNN7EXAMPLE';

describe('共享目录同步：不可信 id 不得拼出团队目录（#92）', () => {
  it('pull：frontmatter id 含 ../ ⇒ 记 errors、不导入、不写出目录', async () => {
    const { parent, shared, local } = makeDirs();
    writeFileSync(
      join(shared, 'evil.md'),
      memFile('../escaped', '恶意内容'),
      'utf-8'
    );

    const report = await pullTeamMemoriesFromSharedDir({
      sharedDir: shared,
      localDir: local,
    });

    expect(report.imported).toBe(0);
    expect(report.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(parent, 'escaped.md'))).toBe(false);
    expect(existsSync(join(local, 'escaped.md'))).toBe(false);
  });

  it('push：frontmatter id 含 ../ ⇒ 记 errors、不上传、不写出目录', async () => {
    const { parent, shared, local } = makeDirs();
    writeFileSync(
      join(local, 'evil.md'),
      memFile('../escaped', '恶意内容'),
      'utf-8'
    );

    const report = await pushTeamMemoriesToSharedDir({
      localDir: local,
      sharedDir: shared,
    });

    expect(report.uploaded).toBe(0);
    expect(report.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(parent, 'escaped.md'))).toBe(false);
  });

  it('resolve：非法 id ⇒ 返回 false 且不写任何文件', async () => {
    const { parent, shared, local } = makeDirs();
    const escaped = join(parent, 'escaped.md');
    writeFileSync(escaped, memFile('escaped', '父目录里的文件'), 'utf-8');

    const ok = await resolveTeamConflict({
      id: '../escaped',
      teamDir: local,
      sharedDir: shared,
      resolution: 'keep_local',
    });

    expect(ok).toBe(false);
    expect(readFileSync(escaped, 'utf-8')).toContain('父目录里的文件');
  });

  it('buildTeamConflictCandidates：跳过非法 id，仅保留合法候选', async () => {
    const { shared, local } = makeDirs();
    writeFileSync(join(local, 'ok.md'), memFile('ok', '本地'), 'utf-8');
    writeFileSync(join(shared, 'ok.md'), memFile('ok', '远端'), 'utf-8');

    const candidates = await buildTeamConflictCandidates({
      teamDir: local,
      sharedDir: shared,
      pullConflicts: ['../escaped', 'ok', 'a/b'],
      pushConflicts: ['C:\\evil', 'ok'],
    });

    expect(candidates.map((candidate) => candidate.id)).toEqual(['ok']);
    expect(candidates[0].localFile).toBe(join(local, 'ok.md'));
    expect(candidates[0].sharedFile).toBe(join(shared, 'ok.md'));
  });
});

describe('共享目录同步：frontmatter 内的密钥同样拒收（#93）', () => {
  it('pull：密钥只在 frontmatter ⇒ 拒收该条', async () => {
    const { shared, local } = makeDirs();
    writeFileSync(
      join(shared, 'fm.md'),
      memFile('fm', '正文干净', `token: ${SECRET_TOKEN}`),
      'utf-8'
    );

    const report = await pullTeamMemoriesFromSharedDir({
      sharedDir: shared,
      localDir: local,
    });

    expect(report.rejectedSecrets).toContain('fm');
    expect(report.imported).toBe(0);
    expect(existsSync(join(local, 'fm.md'))).toBe(false);
  });

  it('push：密钥只在 frontmatter ⇒ 拒发该条', async () => {
    const { shared, local } = makeDirs();
    writeFileSync(
      join(local, 'fm2.md'),
      memFile('fm2', '正文干净', `token: ${SECRET_TOKEN}`),
      'utf-8'
    );

    const report = await pushTeamMemoriesToSharedDir({
      localDir: local,
      sharedDir: shared,
    });

    expect(report.rejectedSecrets).toContain('fm2');
    expect(report.uploaded).toBe(0);
    expect(existsSync(join(shared, 'fm2.md'))).toBe(false);
  });

  it('resolve：采纳源密钥只在 frontmatter ⇒ 拒绝并保持两侧不变', async () => {
    const { shared, local } = makeDirs();
    writeFileSync(
      join(local, 'fm3.md'),
      memFile('fm3', '正文干净', `token: ${SECRET_TOKEN}`),
      'utf-8'
    );
    writeFileSync(join(shared, 'fm3.md'), memFile('fm3', '远端干净'), 'utf-8');

    const ok = await resolveTeamConflict({
      id: 'fm3',
      teamDir: local,
      sharedDir: shared,
      resolution: 'keep_local',
    });

    expect(ok).toBe(false);
    expect(readFileSync(join(shared, 'fm3.md'), 'utf-8')).toContain(
      '远端干净'
    );
  });
});
