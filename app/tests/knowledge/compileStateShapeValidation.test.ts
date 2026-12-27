/**
 * Issue #1309：readCompileState 对磁盘 JSON 做结构校验/归一。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getCompileStatePath,
  readCompileState,
} from '@openliri/knowledge/compileState';

let home: string;
let previousOverride: string | null;
let statePath: string;

function writeState(raw: string): void {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, raw, 'utf-8');
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compile-state-shape-'));
  setUserDataDirOverride(home);
  statePath = getCompileStatePath();
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('compileState 结构校验', () => {
  it('损坏 docs 归一为空对象；非法顶层返回 null；合法状态保留', async () => {
    writeState(JSON.stringify({ lastCompileAt: 1, docs: null }));
    const bad = await readCompileState();
    expect(bad).not.toBeNull();
    expect(bad!.lastCompileAt).toBe(1);
    expect(bad!.docs).toEqual({});

    writeState(JSON.stringify([]));
    expect(await readCompileState()).toBeNull();
    writeState(JSON.stringify('x'));
    expect(await readCompileState()).toBeNull();

    const valid = {
      lastCompileAt: 123,
      lastVersion: 2,
      lintErrorBaseline: 1,
      docs: { a: { mtime: 1, compiledAt: 2 } },
    };
    writeState(JSON.stringify(valid));
    const ok = await readCompileState();
    expect(ok).not.toBeNull();
    expect(ok!.lastCompileAt).toBe(123);
    expect(ok!.lastVersion).toBe(2);
    expect(ok!.lintErrorBaseline).toBe(1);
    expect(ok!.docs).toEqual(valid.docs);
  });
});
