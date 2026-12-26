/**
 * team_create / team_delete 与团队任务板绑定（WF-BMK-6）：
 *  - team_create 写入 team 文件记录 taskBoardTeamId 并在出参暴露 task_board_team_id；
 *  - team_delete 仅终止本 team 的活跃 teammate（无 force 则拒绝），
 *    仅墓碑归档本 team 的活动卡片（其他 team / 已删卡片不动），并删除团队文件。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamCreateTool } from '@openliri/tool-session/TeamCreateTool/TeamCreateTool';
import {
  TeamDeleteTool,
  selectTeamTeammates,
  type TeamTaskBoardPort,
  type TeamTeammateControl,
} from '@openliri/tool-session/TeamDeleteTool/TeamDeleteTool';

const oldDataDir = process.env.LIRI_DATA_DIR;
const tempDirs: string[] = [];

afterEach(() => {
  if (oldDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = oldDataDir;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function useTempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-team-board-binding-'));
  tempDirs.push(dir);
  process.env.LIRI_DATA_DIR = dir;
  return dir;
}

describe('team_create / team_delete 任务板绑定', () => {
  it('team_create 记录 taskBoardTeamId 并经出参暴露 task_board_team_id', async () => {
    useTempDataDir();
    const tool = new TeamCreateTool();
    const result = await tool.execute(
      { team_name: 'alpha-squad' },
      {} as never
    );
    expect(result.success).not.toBe(false);
    const data = result.data as {
      team_name: string;
      team_file_path: string;
      task_board_team_id: string;
    };
    expect(data.team_name).toBe('alpha-squad');
    expect(data.task_board_team_id).toBe('alpha-squad');
    expect(existsSync(data.team_file_path)).toBe(true);
    const file = JSON.parse(readFileSync(data.team_file_path, 'utf8')) as {
      taskBoardTeamId?: string;
    };
    expect(file.taskBoardTeamId).toBe('alpha-squad');
  });

  it('selectTeamTeammates 仅命中成员名 / lead / name@team', () => {
    const selected = selectTeamTeammates(
      [
        { id: 'h1', name: 'team-lead' },
        { id: 'h2', name: 'worker@alpha' },
        { id: 'h3', name: 'worker' },
        { id: 'h4', name: 'other' },
      ],
      {
        name: 'alpha',
        leadAgentId: 'team-lead@alpha',
        members: [{ name: 'team-lead' }],
      }
    );
    expect(selected.map((item) => item.id)).toEqual(['h1', 'h2']);
  });

  it('team_delete：无 force 拒绝；force 仅终止本团队并归档本团队卡片', async () => {
    useTempDataDir();
    const created = await new TeamCreateTool().execute(
      { team_name: 'beta-squad' },
      {} as never
    );
    const teamFilePath = (created.data as { team_file_path: string })
      .team_file_path;
    const teamName = (created.data as { team_name: string }).team_name;

    const deletedIds: string[] = [];
    const boardPort: TeamTaskBoardPort = {
      listKanbanCards: async () => [
        { id: 'kb_team', teamId: teamName },
        { id: 'kb_other', teamId: 'other-team' },
        { id: 'kb_gone', teamId: teamName, deletedAt: 123 },
      ],
      deleteKanbanCard: async (id: string) => {
        deletedIds.push(id);
      },
    };
    const killed: string[] = [];
    const teammateManager: TeamTeammateControl = {
      getActiveTeammates: () => [
        { id: 'h-lead', name: 'team-lead' },
        { id: 'h-beta', name: `worker@${teamName}` },
        { id: 'h-other', name: 'other-worker' },
      ],
      killTeammate: async (id: string) => {
        killed.push(id);
      },
    };
    const tool = new TeamDeleteTool({
      taskBoard: boardPort,
      teammateManager,
    });

    const refused = await tool.execute({ team_name: teamName }, {} as never);
    expect(refused.success).not.toBe(false);
    const refusedData = refused.data as { success: boolean; message: string };
    expect(refusedData.success).toBe(false);
    expect(refusedData.message).toContain('force=true');
    expect(existsSync(teamFilePath)).toBe(true);
    expect(killed).toEqual([]);
    expect(deletedIds).toEqual([]);

    const deleted = await tool.execute(
      { team_name: teamName, force: true },
      {} as never
    );
    expect(deleted.success).not.toBe(false);
    const data = deleted.data as {
      success: boolean;
      terminated_teammates?: string[];
      archived_tasks?: number;
    };
    expect(data.success).toBe(true);
    expect(data.terminated_teammates).toEqual([
      'team-lead',
      `worker@${teamName}`,
    ]);
    expect(data.archived_tasks).toBe(1);
    expect(killed).toEqual(['h-lead', 'h-beta']);
    expect(deletedIds).toEqual(['kb_team']);
    expect(existsSync(teamFilePath)).toBe(false);
  });
});
