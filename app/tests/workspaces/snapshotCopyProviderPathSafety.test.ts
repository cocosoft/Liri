/**
 * P0（issue #2603）：`SnapshotCopyProvider` 的快照根越界防护回归。
 *
 * 修复前：`prepare` 用 `resolve(baseDir, runId)` 直接拼路径且不校验 ⇒ `../x` 可在快照根外建目录；
 * `dispose` 对任意 `handle.cwd` 递归删除 ⇒ 伪造句柄可删任意目录。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SnapshotCopyProvider } from '../../../packages/workspaces/src/workspaces/provider/SnapshotCopyProvider';
import type { WorkspaceHandle } from '../../../packages/workspaces/src/workspaces/provider/WorkspaceProvider';

const created: string[] = [];

function makeSandbox(): { base: string; src: string; snapBase: string } {
  const base = mkdtempSync(join(tmpdir(), 'snapshot-copy-guard-'));
  created.push(base);
  const src = join(base, 'src');
  const snapBase = join(base, 'snapbase');
  mkdirSync(src, { recursive: true });
  mkdirSync(snapBase, { recursive: true });
  writeFileSync(join(src, 'a.txt'), 'hello\n', 'utf-8');
  return { base, src, snapBase };
}

async function prepareError(
  provider: SnapshotCopyProvider,
  projectRoot: string,
  runId: string
): Promise<string> {
  try {
    await provider.prepare({ projectRoot, runId });
  } catch (error) {
    return String((error as { code?: string }).code ?? error);
  }
  throw new Error(`prepare 未拒绝非法 runId: ${runId}`);
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SnapshotCopyProvider — 快照根越界防护（#2603）', () => {
  it('拒绝 ../ 与绝对路径 runId，且不在快照根外落盘', async () => {
    const { base, src, snapBase } = makeSandbox();
    const provider = new SnapshotCopyProvider({ baseDir: snapBase });

    expect(await prepareError(provider, src, '../escaped')).toBe(
      'WORKSPACE_SNAPSHOT_INVALID_RUN_ID'
    );
    expect(await prepareError(provider, src, join(base, 'absolute'))).toBe(
      'WORKSPACE_SNAPSHOT_INVALID_RUN_ID'
    );
    expect(await prepareError(provider, src, 'nested/child')).toBe(
      'WORKSPACE_SNAPSHOT_INVALID_RUN_ID'
    );

    expect(existsSync(join(base, 'escaped'))).toBe(false);
    expect(existsSync(join(base, 'absolute'))).toBe(false);
  });

  it('正常 runId 在快照根内创建快照并可清理', async () => {
    const { src, snapBase } = makeSandbox();
    const provider = new SnapshotCopyProvider({ baseDir: snapBase });

    const handle = await provider.prepare({ projectRoot: src, runId: 'run-1' });
    expect(handle.cwd).toBe(join(snapBase, 'run-1'));
    expect(existsSync(join(handle.cwd, 'a.txt'))).toBe(true);

    await provider.dispose(handle, { keep: false });
    expect(existsSync(handle.cwd)).toBe(false);
    expect(existsSync(snapBase)).toBe(true);
  });

  it('dispose 拒绝删除快照根之外的目录（伪造句柄）', async () => {
    const { base, snapBase } = makeSandbox();
    const provider = new SnapshotCopyProvider({ baseDir: snapBase });
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'keep\n', 'utf-8');

    const forged: WorkspaceHandle = {
      runId: 'x',
      projectKey: base,
      strategy: 'snapshot-copy',
      cwd: outside,
      metadata: {},
    };

    await expect(provider.dispose(forged, { keep: false })).rejects.toThrow(
      /越出快照根/
    );
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });

  it('dispose 拒绝删除快照根自身', async () => {
    const { base, snapBase } = makeSandbox();
    const provider = new SnapshotCopyProvider({ baseDir: snapBase });
    const rootHandle: WorkspaceHandle = {
      runId: 'x',
      projectKey: base,
      strategy: 'snapshot-copy',
      cwd: snapBase,
      metadata: {},
    };

    await expect(provider.dispose(rootHandle, { keep: false })).rejects.toThrow(
      /越出快照根/
    );
    expect(existsSync(snapBase)).toBe(true);
  });
});
