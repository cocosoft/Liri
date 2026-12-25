/**
 * 快照/恢复/删除工具直接回归（二次评估补测试）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';
import { KnowledgeSnapshotsTool } from '@openliri/knowledge/tools/KnowledgeSnapshotsTool';
import { KnowledgeRestoreTool } from '@openliri/knowledge/tools/KnowledgeRestoreTool';
import { KnowledgeDeleteTool } from '@openliri/knowledge/tools/KnowledgeDeleteTool';

let tempHome: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-lifecycle-'));
  setUserDataDirOverride(tempHome);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(tempHome, { recursive: true, force: true });
  } catch {
    // Windows：SQLite 句柄释放滞后时交给系统清理
  }
});

describe('knowledge_snapshots / restore / delete 工具', () => {
  it('更新产生快照 → 列表可见 → 恢复需要确认并恢复旧正文', async () => {
    const writer = new KnowledgeBaseWriter();
    const entry = {
      title: '生命周期文档',
      category: 'test',
      tags: [],
      source: 'manual',
    };
    expect((await writer.writeEntry({ ...entry, content: '版本1' })).action).toBe(
      'created'
    );
    expect(
      (await writer.writeEntry({ ...entry, content: '版本2' })).action
    ).toBe('updated');

    const snapshotsTool = new KnowledgeSnapshotsTool();
    const listed = await snapshotsTool.execute(
      { title: '生命周期文档' },
      {} as never
    );
    expect(listed.status).toBe(ToolExecutionStatus.SUCCESS);
    const snapshots = listed.data as string[];
    expect(snapshots.length).toBeGreaterThanOrEqual(1);

    const restoreTool = new KnowledgeRestoreTool();
    const unconfirmed = await restoreTool.execute(
      { title: '生命周期文档', snapshot: snapshots[0]! },
      {} as never
    );
    expect(unconfirmed.status).toBe(ToolExecutionStatus.FAILURE);

    const restored = await restoreTool.execute(
      {
        title: '生命周期文档',
        snapshot: snapshots[0]!,
        confirm: true,
      },
      {} as never
    );
    expect(restored.status).toBe(ToolExecutionStatus.SUCCESS);
    const content = readFileSync(
      join(tempHome, 'knowledge', '生命周期文档.md'),
      'utf-8'
    );
    expect(content).toContain('版本1');
  });

  it('knowledge_delete 未确认时拒绝，且不删除文件', async () => {
    const writer = new KnowledgeBaseWriter();
    await writer.writeEntry({
      title: '待删文档',
      content: '正文',
      category: 'test',
      tags: [],
      source: 'manual',
    });
    const deleteTool = new KnowledgeDeleteTool();
    const result = await deleteTool.execute(
      { title: '待删文档' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(existsSync(join(tempHome, 'knowledge', '待删文档.md'))).toBe(true);
  });
});
