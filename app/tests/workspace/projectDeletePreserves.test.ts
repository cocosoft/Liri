/**
 * Phase 0.B：移除工作区（删除注册）不得删除用户目录、项目历史或会话日志。
 *
 * 对标 DSH WorkspaceRegistry.delete：只移除注册记录/顺序/账本，目录、用户文件、
 * 实时会话与持久日志保持不动。Liri 当前 `ProjectStore.delete` 会清理
 * `data/history/<projectId>`，本测试锁定该破坏性行为被移除。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';

const tmpDirs: string[] = [];
const prevDataDir = process.env.LIRI_DATA_DIR;

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

describe('ProjectStore.delete — 只移除注册，保留用户数据', () => {
  it('保留 sandbox 目录/文件与项目历史，只移除项目注册记录', () => {
    const liriDir = mkdtempSync(join(tmpdir(), 'del-preserve-liri-'));
    const sandboxDir = mkdtempSync(join(tmpdir(), 'del-preserve-sandbox-'));
    tmpDirs.push(liriDir, sandboxDir);

    process.env.LIRI_DATA_DIR = liriDir;
    const store = new ProjectStore(liriDir, new WorkItemStore(liriDir));
    const project = store.create({
      workspaceId: 'default',
      name: 'keep-my-work',
      sandboxPath: sandboxDir,
    });

    const sandboxFile = join(sandboxDir, 'important.txt');
    writeFileSync(sandboxFile, 'user work', 'utf-8');
    const historyDir = join(liriDir, 'history', project.id);
    mkdirSync(historyDir, { recursive: true });
    const historyFile = join(historyDir, 'events.jsonl');
    writeFileSync(historyFile, '{"type":"event"}\n', 'utf-8');

    expect(store.delete(project.id)).toBe(true);

    // 注册记录移除（项目目录消失、列表不再出现）
    expect(existsSync(join(liriDir, 'projects', project.id))).toBe(false);
    expect(store.list().map((p) => p.id)).not.toContain(project.id);
    expect(store.get(project.id)).toBeNull();

    // 用户数据保留
    expect(existsSync(sandboxFile)).toBe(true);
    expect(existsSync(historyFile)).toBe(true);
  });
});
