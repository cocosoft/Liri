/**
 * GitHub #578：TeamMemoryService 远程读取非法日期回退 + 文件名主键规范化。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamMemoryService } from '@openliri/infra/memory/services/TeamMemoryService';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const dirs: string[] = [];

function readRemote(teamDir: string): Memory[] {
  const service = new TeamMemoryService(
    {} as never,
    { teamMemoryDir: teamDir, teamId: 'team-1', enabled: false }
  );
  const internal = service as unknown as {
    readRemoteTeamMemories(): Memory[];
  };
  return internal.readRemoteTeamMemories();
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

describe('TeamMemoryService 远程解析（#578）', () => {
  it('非法日期回退有效 Date；renamed.md 内 id: stale 以文件名为准；非法 id 跳过', () => {
    const teamDir = mkdtempSync(join(tmpdir(), 'team-remote-parse-'));
    dirs.push(teamDir);
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(
      join(teamDir, 'renamed.md'),
      '---\nid: stale\nname: Renamed\ntype: reference\ncreatedAt: not-a-date\nupdatedAt: also-bad\nexpiresAt: nope\n---\nbody\n'
    );
    writeFileSync(
      join(teamDir, 'evil.md'),
      '---\nid: ../evil\nname: Evil\ntype: reference\n---\nbody\n'
    );

    const memories = readRemote(teamDir);
    expect(memories.map((m) => m.id)).toEqual(['renamed']);
    const parsed = memories[0];
    expect(Number.isNaN(parsed.createdAt.getTime())).toBe(false);
    expect(Number.isNaN(parsed.updatedAt.getTime())).toBe(false);
    expect(Number.isNaN(parsed.metadata.createdAt.getTime())).toBe(false);
    expect(parsed.metadata.expiresAt).toBeUndefined();
  });
});
