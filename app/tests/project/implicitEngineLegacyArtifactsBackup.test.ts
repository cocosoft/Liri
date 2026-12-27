import { describe, it, expect, afterAll } from 'bun:test';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

const root = join(
  tmpdir(),
  `implicit-legacy-art-${Date.now()}-${Math.random().toString(16).slice(2)}`
);

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

function freshLegacyProject(projectId: string, artifactsRaw: string): string {
  const dir = join(root, projectId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rules.md'), '### [goal] g\n', 'utf8');
  writeFileSync(join(dir, 'artifacts.json'), artifactsRaw, 'utf8');
  return dir;
}

function backupsOf(dir: string): string[] {
  return readdirSync(dir).filter(
    (f) => f.startsWith('artifacts.json.corrupt-') && f.endsWith('.bak')
  );
}

describe('ImplicitEngineHook.persist — legacy artifacts.json 损坏处理', () => {
  it('非法 JSON 先备份原始字节再写入新构件', async () => {
    const projectId = 'p-legacy-invalid-json';
    const dir = freshLegacyProject(projectId, '{broken');

    const result = await ImplicitEngineHook.persist(
      projectId,
      '产出：E:\\out\\invoice.pdf',
      root
    );

    expect(result.deliverables).toBe(1);
    const backups = backupsOf(dir);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]), 'utf8')).toBe('{broken');
    const saved = JSON.parse(
      readFileSync(join(dir, 'artifacts.json'), 'utf8')
    ) as Array<{ content?: string }>;
    expect(saved.some((a) => String(a.content).includes('invoice.pdf'))).toBe(
      true
    );
  });

  it('非数组 JSON 视为损坏并正常保存新构件', async () => {
    const projectId = 'p-legacy-non-array';
    const dir = freshLegacyProject(projectId, '{"not":"array"}');

    const result = await ImplicitEngineHook.persist(
      projectId,
      '产出：E:\\out\\report.docx',
      root
    );

    expect(result.deliverables).toBe(1);
    const backups = backupsOf(dir);
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]), 'utf8')).toBe('{"not":"array"}');
    const saved = JSON.parse(
      readFileSync(join(dir, 'artifacts.json'), 'utf8')
    ) as Array<{ content?: string }>;
    expect(saved.some((a) => String(a.content).includes('report.docx'))).toBe(
      true
    );
  });
});
