// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 门禁自证：`scripts/lint-error-handling.ts --check`（P1，2026-12-12）
 *
 * 机制与 `architectureRuleSelfProof.test.ts` 同源：临时夹具工程 + 真实脚本 +
 * `PYAPP_PROJECT_DIR='.'`。目的是证明这条门禁**既能放行、也能阻断**——
 * 只测「正常工程不红」会把「检查器永远返回 0」这种静默失效也判为通过（AR-3）。
 *
 * | 场景 | 夹具 | 期望 |
 * |---|---|---|
 * | 无静默 catch | 基线 `{}` + `handleError` | exit 0 |
 * | 新增静默 catch | 基线 `{}` + `catch { return null }` | exit 1 |
 * | 基线已登记该数 | 基线 `{文件:1}` | exit 0 |
 * | 存量下降 | 基线 `{文件:3}` + 实际 1 | exit 0 + 下调提示 |
 * | 显式忽略 | `@ignore-catch` | exit 0 |
 * | 基线缺失 | 不写基线文件 | exit 2（fail-closed） |
 * | 基线非法 | `{version:1,files:"x"}` | exit 2（fail-closed） |
 * | 扫描根失效 | 无 `app/src` | exit 2（不得静默当绿） |
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = resolve(
  import.meta.dir,
  '../../../scripts/lint-error-handling.ts'
);

const SOURCE_SILENT =
  'export function f() { try { g(); } catch (e) { return null; } }\n';
const SOURCE_REPORTED =
  'export function f() { try { g(); } catch (e) { handleError(e, {}); } }\n';
const SOURCE_IGNORED =
  'export function f() { try { g(); } catch (e) { /* @ignore-catch — 探测失败可忽略 */ } }\n';

let baseDir = '';

beforeAll(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'liri-error-handling-'));
});

afterAll(() => {
  if (baseDir) rmSync(baseDir, { recursive: true, force: true });
});

/** 建夹具；`files` 为相对路径 → 内容 */
function makeFixture(name: string, files: Record<string, string>): string {
  const root = join(baseDir, name);
  mkdirSync(root, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

/** 写基线（`files` 为 silent 计数） */
function baselineFile(files: Record<string, number>): Record<string, string> {
  return {
    '.trae/architecture/error-handling-baseline.json': `${JSON.stringify(
      { version: 1, totals: {}, files },
      null,
      2
    )}\n`,
  };
}

function runCheck(root: string): { code: number; output: string } {
  const result = spawnSync(process.execPath, ['run', SCRIPT, '--check'], {
    cwd: root,
    env: { ...process.env, PYAPP_PROJECT_DIR: '.' },
    encoding: 'utf-8',
    timeout: 120_000,
  });
  return {
    code: result.status ?? -1,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  };
}

describe('lint:error-handling --check 门禁自证', () => {
  it('无静默 catch ⇒ 放行', () => {
    const root = makeFixture('clean', {
      'app/src/demo.ts': SOURCE_REPORTED,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('无新增静默 catch');
    expect(code).toBe(0);
  }, 30_000);

  it('新增静默 catch ⇒ 阻断', () => {
    const root = makeFixture('regression', {
      'app/src/demo.ts': SOURCE_SILENT,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('新增静默 catch');
    expect(code).toBe(1);
  }, 30_000);

  it('基线已登记同一计数 ⇒ 不阻断（存量冻结）', () => {
    const root = makeFixture('frozen', {
      'app/src/demo.ts': SOURCE_SILENT,
      ...baselineFile({ 'app/src/demo.ts': 1 }),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('存量下降 ⇒ 放行并提示可下调基线', () => {
    const root = makeFixture('improved', {
      'app/src/demo.ts': SOURCE_SILENT,
      ...baselineFile({ 'app/src/demo.ts': 3 }),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('存量已下降');
    expect(code).toBe(0);
  }, 30_000);

  it('@ignore-catch 显式忽略 ⇒ 放行', () => {
    const root = makeFixture('ignored', {
      'app/src/demo.ts': SOURCE_IGNORED,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('基线缺失 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-baseline', {
      'app/src/demo.ts': SOURCE_REPORTED,
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('基线缺失');
    expect(code).toBe(2);
  }, 30_000);

  it('基线结构非法 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('bad-baseline', {
      'app/src/demo.ts': SOURCE_REPORTED,
      '.trae/architecture/error-handling-baseline.json': JSON.stringify({
        version: 1,
        files: 'not-an-object',
      }),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('fail-closed');
    expect(code).toBe(2);
  }, 30_000);

  it('扫描根失效（0 个 catch）⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-source', {
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('0 个 catch');
    expect(code).toBe(2);
  }, 30_000);
});
