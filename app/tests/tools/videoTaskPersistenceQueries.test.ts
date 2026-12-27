/**
 * Issue #1363：VideoTaskPersistence 查询 API：
 * - listByStatus([]) 应返回 [] 而非 SQL 语法错误；
 * - listBySourceImagePath 精确匹配应覆盖 source_image_url（生产写入列），
 *   模糊回退需转义 LIKE 通配符，避免同名不同目录/含 %_ 的 basename 串匹配。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VideoTaskPersistence } from '../../../packages/tool-media/src/tool-media/VideoGenerateTool/VideoTaskPersistence';
import type { VideoTaskRecord } from '../../../packages/tool-media/src/tool-media/VideoGenerateTool/VideoTaskPersistence';

let tempDir = '';
let persistence: VideoTaskPersistence;

function createTask(
  overrides: Partial<VideoTaskRecord> & Pick<VideoTaskRecord, 'id'>
): void {
  persistence.create({
    status: 'completed',
    mode: 'image-to-video',
    prompt: '',
    progress: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'video-task-persist-'));
  persistence = new VideoTaskPersistence(join(tempDir, 'tasks.sqlite'));
});

afterEach(() => {
  try {
    persistence.close();
  } catch {
    // 已关闭时忽略
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('VideoTaskPersistence 查询（Issue #1363）', () => {
  it('listByStatus([]) 返回空数组而不抛 SQL 错误', () => {
    expect(persistence.listByStatus([])).toEqual([]);
  });

  it('正常状态过滤仍工作', () => {
    createTask({ id: 'pending-1', status: 'pending', createdAt: 1 });
    createTask({ id: 'done-1', status: 'completed', createdAt: 2 });
    const completed = persistence.listByStatus(['completed']);
    expect(completed.map((t) => t.id)).toEqual(['done-1']);
  });

  it('同名不同目录的源图只命中精确路径', () => {
    createTask({
      id: 'task-a',
      sourceImageUrl: '/dir-a/photo.png',
      createdAt: 1,
    });
    createTask({
      id: 'task-b',
      sourceImageUrl: '/dir-b/photo.png',
      createdAt: 2,
    });
    const matched = persistence.listBySourceImagePath('/dir-a/photo.png');
    expect(matched.map((t) => t.id)).toEqual(['task-a']);
  });

  it('模糊回退转义 LIKE 通配符，不误匹配含 %/_ 的同名模式', () => {
    createTask({
      id: 'literal',
      sourceImageUrl: '/server/100%_done.png',
      createdAt: 1,
    });
    createTask({
      id: 'wildcard',
      sourceImageUrl: '/server/100X_done.png',
      createdAt: 2,
    });
    const matched = persistence.listBySourceImagePath('/local/100%_done.png');
    expect(matched.map((t) => t.id)).toEqual(['literal']);
  });
});
