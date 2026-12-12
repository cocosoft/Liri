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
 * 门禁自证：`scripts/lint-tool-failure-attribution.ts --check`（P3，2026-12-12）
 *
 * 机制与 `errorHandlingGate.test.ts` 同源：临时夹具工程 + 真实脚本 +
 * `PYAPP_PROJECT_DIR='.'`。目的是证明这条门禁**既能放行、也能阻断**——
 * 只测「正常工程不红」会把「检查器永远返回 0」这种静默失效也判为通过（AR-3）。
 *
 * | 场景 | 夹具 | 期望 |
 * |---|---|---|
 * | 失败字面量带 `failureKind` | 基线 `{}` | exit 0 |
 * | 失败字面量零归因 | 基线 `{}` | exit 1 |
 * | 基线已登记该计数 | 基线 `{文件:1}` | exit 0 |
 * | `@tool-failure-exempt` 带原因 | 基线 `{}` | exit 0 |
 * | `@tool-failure-exempt` 无原因 | 基线 `{}` | exit 1（空原因不算登记） |
 * | `failureKind` 取值越界 | 基线 `{}` | exit 1 |
 * | 基线缺失 | 不写基线文件 | exit 2（fail-closed） |
 * | 基线非法 | `{version:1,files:"x"}` | exit 2（fail-closed） |
 * | 扫描根失效 | 无工具文件 | exit 2（不得静默当绿） |
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(
  import.meta.dir,
  '../../../scripts/lint-tool-failure-attribution.ts'
);

const TOOL_FILE = 'packages/tool-demo/src/demo/DemoTool.ts';

const SOURCE_ATTRIBUTED =
  "export function f() { return { success: false, error: 'x', failureKind: 'tool_error' }; }\n";
const SOURCE_UNATTRIBUTED =
  "export function f() { return { success: false, error: 'x' }; }\n";
const SOURCE_EXEMPT =
  "// @tool-failure-exempt 中间结果，信封在调用方组装\nexport function f() { return { success: false, error: 'x' }; }\n";
const SOURCE_EXEMPT_NO_REASON =
  "// @tool-failure-exempt\nexport function f() { return { success: false, error: 'x' }; }\n";
const SOURCE_INVALID_KIND =
  "export function f() { return { success: false, failureKind: 'bogus' }; }\n";

let baseDir = '';

beforeAll(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'liri-tool-failure-'));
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

/** 写基线（`files` 为各文件零归因计数） */
function baselineFile(files: Record<string, number>): Record<string, string> {
  return {
    '.trae/architecture/tool-failure-attribution-baseline.json': `${JSON.stringify(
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

describe('lint:tool-failure --check 门禁自证', () => {
  it('失败字面量带 failureKind ⇒ 放行', () => {
    const root = makeFixture('clean', {
      [TOOL_FILE]: SOURCE_ATTRIBUTED,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('无新增零归因失败出口');
    expect(code).toBe(0);
  }, 30_000);

  it('失败字面量零归因 ⇒ 阻断', () => {
    const root = makeFixture('regression', {
      [TOOL_FILE]: SOURCE_UNATTRIBUTED,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('新增零归因失败出口');
    expect(code).toBe(1);
  }, 30_000);

  it('基线已登记同一计数 ⇒ 不阻断（存量冻结）', () => {
    const root = makeFixture('frozen', {
      [TOOL_FILE]: SOURCE_UNATTRIBUTED,
      ...baselineFile({ [TOOL_FILE]: 1 }),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('@tool-failure-exempt 带原因 ⇒ 放行', () => {
    const root = makeFixture('exempt', {
      [TOOL_FILE]: SOURCE_EXEMPT,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('@tool-failure-exempt 无原因 ⇒ 阻断（空原因不算登记）', () => {
    const root = makeFixture('exempt-no-reason', {
      [TOOL_FILE]: SOURCE_EXEMPT_NO_REASON,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(1);
  }, 30_000);

  it('failureKind 取值越界 ⇒ 阻断', () => {
    const root = makeFixture('invalid-kind', {
      [TOOL_FILE]: SOURCE_INVALID_KIND,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('failureKind 取值越界');
    expect(code).toBe(1);
  }, 30_000);

  it('基线缺失 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-baseline', {
      [TOOL_FILE]: SOURCE_ATTRIBUTED,
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('基线缺失');
    expect(code).toBe(2);
  }, 30_000);

  it('基线结构非法 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('bad-baseline', {
      [TOOL_FILE]: SOURCE_ATTRIBUTED,
      '.trae/architecture/tool-failure-attribution-baseline.json':
        JSON.stringify({ version: 1, files: 'not-an-object' }),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('fail-closed');
    expect(code).toBe(2);
  }, 30_000);

  it('扫描根失效（0 个工具文件）⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-source', {
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('扫描根失效');
    expect(code).toBe(2);
  }, 30_000);
});
