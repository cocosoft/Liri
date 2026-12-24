/**
 * Task 18：长日志健康检查优先使用已校验投影快照；回退导出避免整份 JSON 字符串复制。
 */
import { afterEach, describe, expect, test } from 'bun:test';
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
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { buildSessionKernelHealthReport } from '@modules/session/kernel/SessionKernelHealth';
import { rollbackKernelSessionToLegacy } from '@modules/session/kernel/SessionCanaryRollback';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-large-session-'));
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

const COUNT = 5000;

async function seedLargeSession(root: string) {
  const sid = 's-large';
  const kernelRoot = join(root, 'kernel');
  const dir = join(kernelRoot, `s_${encodeURIComponent(sid)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'format.json'), '{"generation":1}', 'utf-8');
  const lines: string[] = [];
  for (let seq = 1; seq <= COUNT; seq++) {
    lines.push(
      JSON.stringify({
        type: 'user/message',
        schemaVersion: 1,
        seq,
        time: 1700000000000 + seq,
        sessionId: sid,
        data: { content: `m${seq}`, messageId: `u${seq}` },
      }),
    );
  }
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`, 'utf-8');
  const port = new JsonlSessionPersistence(kernelRoot);
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  await store.save({
    ...DEFAULT_SESSION_CANARY_POLICY,
    mode: 'all',
    allowlist: [sid],
  });
  const runtime = new KernelSessionRuntime({
    port,
    store,
    legacyFilePathForSession: (id) =>
      join(root, 'legacy', id, 'messages.jsonl'),
    projectionSnapshotRoot: kernelRoot,
  });
  await runtime.observe(sid);
  await runtime.close();
  return { sid, kernelRoot, port, store };
}

describe('Task 18 长日志读路径', () => {
  test('health 命中已校验快照消息数，仍流式核对 seq/事件数', async () => {
    const root = newRoot();
    const { sid, kernelRoot } = await seedLargeSession(root);
    const report = await buildSessionKernelHealthReport({
      kernelSessionsDir: kernelRoot,
      legacySessionsDir: join(root, 'legacy'),
    });
    const session = report.sessions.find((s) => s.sessionId === sid);
    expect(session?.eventCount).toBe(COUNT);
    expect(session?.messageCount).toBe(COUNT);
    expect(session?.seqContiguous).toBe(true);
    expect(session?.messageCountFromSnapshot).toBe(true);
  });

  test('rollback 流式导出大事件日志并保持输出行数/文件完整', async () => {
    const root = newRoot();
    const { sid, port, store } = await seedLargeSession(root);
    const legacyFilePath = join(root, 'legacy', sid, 'messages.jsonl');
    mkdirSync(join(root, 'legacy', sid), { recursive: true });
    const result = await rollbackKernelSessionToLegacy({
      sessionId: sid,
      port,
      store,
      legacyFilePath,
    });
    expect(result.exportedMessages).toBe(COUNT);
    expect(result.exportedEvents).toBe(COUNT);
    expect(existsSync(legacyFilePath)).toBe(true);
    const eventsPath = join(root, 'legacy', sid, 'events.jsonl');
    expect(existsSync(eventsPath)).toBe(true);
    expect(readFileSync(eventsPath, 'utf-8').trim().split('\n').length).toBe(
      COUNT,
    );
    expect(
      readFileSync(legacyFilePath, 'utf-8').trim().split('\n').length,
    ).toBe(COUNT);
    expect((await store.load()).disableList).toContain(sid);
  });
});
