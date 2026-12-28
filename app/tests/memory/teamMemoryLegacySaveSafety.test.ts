/**
 * GitHub #319：遗留 TeamMemoryService 远程落盘安全（路径穿越/密钥/失败保留旧文件）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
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
import { TeamMemoryService } from '@openliri/infra/memory/services/TeamMemoryService';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];

function makeMemory(id: string, content: string): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({ name: id, type: 'project_knowledge' }),
    createdAt: now,
    updatedAt: now,
  };
}

function makeService(teamDir: string): {
  service: TeamMemoryService;
  save: (memories: Memory[]) => void;
} {
  const service = new TeamMemoryService({} as never, {
    teamMemoryDir: teamDir,
    teamId: 'team-1',
    enabled: false,
  });
  const internal = service as unknown as {
    saveRemoteTeamMemories(memories: Memory[]): void;
  };
  return {
    service,
    save: (memories) => internal.saveRemoteTeamMemories(memories),
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('遗留 TeamMemoryService 落盘安全（#319）', () => {
  it('拒绝 ../ 路径穿越 id，目录外不产生文件，正常 id 正常落盘', () => {
    const root = mkdtempSync(join(tmpdir(), 'team-legacy-safety-'));
    dirs.push(root);
    const teamDir = join(root, 'team');
    mkdirSync(teamDir, { recursive: true });
    const { save } = makeService(teamDir);

    save([
      makeMemory('../escaped', 'secret path'),
      makeMemory('safe-id', 'ok'),
    ]);

    expect(existsSync(join(root, 'escaped.md'))).toBe(false);
    expect(existsSync(join(teamDir, 'safe-id.md'))).toBe(true);
  });

  it('远端内容命中密钥扫描时不落盘', () => {
    const root = mkdtempSync(join(tmpdir(), 'team-legacy-secret-'));
    dirs.push(root);
    const teamDir = join(root, 'team');
    mkdirSync(teamDir, { recursive: true });
    const { save } = makeService(teamDir);

    save([
      makeMemory('secret-mem', 'key sk-proj-abcdefghijklmnopqrstuvwxyz123456'),
    ]);

    expect(existsSync(join(teamDir, 'secret-mem.md'))).toBe(false);
  });

  it('写入失败时保留目录内既有团队记忆文件', () => {
    const root = mkdtempSync(join(tmpdir(), 'team-legacy-failure-'));
    dirs.push(root);
    const teamDir = join(root, 'team');
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(join(teamDir, 'keep.md'), 'keep old content', 'utf-8');
    // 目标路径是目录 ⇒ rename 失败，模拟写入异常
    mkdirSync(join(teamDir, 'blocked.md'), { recursive: true });
    const { save } = makeService(teamDir);

    expect(() => save([makeMemory('blocked', 'new content')])).toThrow();
    expect(existsSync(join(teamDir, 'keep.md'))).toBe(true);
    expect(readFileSync(join(teamDir, 'keep.md'), 'utf-8')).toBe(
      'keep old content'
    );
  });
});
