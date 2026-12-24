/**
 * 阶段 P2：事件派生内核会话目录投影测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  projectKernelSessionById,
  projectKernelSessionCatalog,
} from '@modules/session/kernel/SessionCatalogProjection';
import type { SessionEventInput } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-catalog-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function input(
  type: SessionEventInput['type'],
  data: Record<string, unknown>,
  time: number
): SessionEventInput {
  return { type, data, time, schemaVersion: 1 } as SessionEventInput;
}

async function seed(
  port: JsonlSessionPersistence,
  sessionId: string,
  baseTime: number,
  title: string,
  workspacePath: string
) {
  const handle = await port.openForWrite(sessionId);
  await handle.append(input('turn/start', { turn: 1 }, baseTime));
  await handle.append(
    input(
      'user/message',
      { content: `question ${sessionId}`, messageId: `u-${sessionId}` },
      baseTime + 1
    )
  );
  await handle.append(
    input(
      'assistant/text',
      { content: `answer ${sessionId}`, messageId: `a-${sessionId}` },
      baseTime + 2
    )
  );
  await handle.append(
    input('session/title', { title, source: 'final' }, baseTime + 3)
  );
  await handle.append(
    input(
      'session/workspace_changed',
      { workspacePath, source: 'session', effectiveCwd: workspacePath },
      baseTime + 4
    )
  );
  await handle.append(
    input('turn/end', { turn: 1, finishReason: 'stop' }, baseTime + 5)
  );
  await handle.close();
}

describe('事件派生内核会话目录（P2）', () => {
  test('派生摘要字段并按最近活动倒序；keyword 过滤', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await seed(port, 's-old', 1000, 'Old Title', '/ws/old');
    await seed(port, 's-new', 2000, 'New Title', '/ws/new');

    const report = await projectKernelSessionCatalog(port);
    expect(report.total).toBe(2);
    expect(report.entries.map((e) => e.sessionId)).toEqual(['s-new', 's-old']);
    const first = report.entries[0];
    expect(first).toMatchObject({
      sessionId: 's-new',
      title: 'New Title',
      workspacePath: '/ws/new',
      lastSeq: 6,
      lastActivityAt: 2005,
      messageCount: 2,
      roundCount: 1,
      sessionStatus: 'idle',
      openTurnId: null,
      suspendedTurnId: null,
    });

    const byTitle = await projectKernelSessionCatalog(port, {
      keyword: 'old title',
    });
    expect(byTitle.entries.map((e) => e.sessionId)).toEqual(['s-old']);
    const byWorkspace = await projectKernelSessionCatalog(port, {
      keyword: '/ws/new',
    });
    expect(byWorkspace.entries.map((e) => e.sessionId)).toEqual(['s-new']);
    const byId = await projectKernelSessionCatalog(port, {
      keyword: 'S-OLD',
    });
    expect(byId.entries.map((e) => e.sessionId)).toEqual(['s-old']);
  });

  test('单会话投影不调用 list 全量枚举，不存在返回 null', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await seed(port, 's-one', 3000, 'One Title', '/ws/one');
    let listCalls = 0;
    const originalList = port.list.bind(port);
    port.list = async () => {
      listCalls += 1;
      return originalList();
    };

    const session = await projectKernelSessionById(port, 's-one');
    expect(session?.id).toBe('s-one');
    expect(session?.title).toBe('One Title');
    expect(listCalls).toBe(0);

    expect(await projectKernelSessionById(port, 's-missing')).toBeNull();
    expect(listCalls).toBe(0);
  });

  test('空会话默认隐藏，includeEmpty=true 时返回', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const empty = await port.openForWrite('s-empty');
    await empty.close();

    expect((await projectKernelSessionCatalog(port)).total).toBe(0);
    const withEmpty = await projectKernelSessionCatalog(port, {
      includeEmpty: true,
    });
    expect(withEmpty.total).toBe(1);
    expect(withEmpty.entries[0]).toMatchObject({
      sessionId: 's-empty',
      lastSeq: 0,
      messageCount: 0,
      roundCount: 0,
    });
  });
});
