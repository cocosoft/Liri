/**
 * media_deleteBatch 重复路径去重回归（issue #2393）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { join } from 'node:path';
import {
  createMediaDeleteBatchTool,
  getManagedMediaAllowedDirs,
} from '@openliri/tool-media';
import * as permission from '@openliri/infra/permission';
import { mediaStore } from '@openliri/infra/media/store/MediaStore';

const restoreFns: Array<() => void> = [];
afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('media_deleteBatch 去重（issue #2393）', () => {
  it('重复路径只删除一次且计数为唯一文件数', async () => {
    const approvedSpy = spyOn(permission, 'isToolCallApproved').mockReturnValue(
      true
    );
    const calls: string[][] = [];
    const deleteSpy = spyOn(mediaStore, 'deleteBatch').mockImplementation(
      (paths: string[]) => {
        calls.push(paths);
        return paths.map(() => ({ deleted: true }));
      }
    );
    restoreFns.push(
      () => approvedSpy.mockRestore(),
      () => deleteSpy.mockRestore()
    );

    const target = join(getManagedMediaAllowedDirs()[0]!, 'dup.png');
    const tool = createMediaDeleteBatchTool();
    const result = await tool.execute(
      { filePaths: JSON.stringify([target, target]) },
      { sessionId: 's-dup' } as never
    );
    expect(result.status).not.toBe('failure');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(result.data).toMatchObject({
      deletedCount: 1,
      total: 1,
      filePaths: [target],
    });
  });
});
