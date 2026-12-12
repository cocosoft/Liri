/**
 * 门禁自证：`scripts/lint-error-module-consumers.ts --check`（P4，2026-12-12）
 *
 * 机制与 `toolFailureAttributionGate.test.ts` / `errorHandlingGate.test.ts` 同源：
 * 临时夹具工程 + 真实脚本 + `PYAPP_PROJECT_DIR='.'`。目的是证明这条门禁
 * **既能放行、也能阻断** —— 只测「正常工程不红」会把「检查器永远返回 0」这种静默失效
 * 也判为通过（AR-3）。
 *
 * | 场景 | 夹具 | 期望 |
 * |---|---|---|
 * | 导出有定义文件之外的消费者 | 基线 `{}` | exit 0 |
 * | 零消费者且未标注 | 基线 `{}` | exit 1 |
 * | 零消费者但声明级 `@deprecated` | 基线 `{}` | exit 0 |
 * | 零消费者但文件头 `@deprecated` | 基线 `{}` | exit 0 |
 * | 仅在注释里被提到（不算消费者） | 基线 `{}` | exit 1 |
 * | 基线已登记该计数 | 基线 `{文件:1}` | exit 0 |
 * | 基线缺失 | 不写基线文件 | exit 2（fail-closed） |
 * | 基线非法 | `{version:1,files:"x"}` | exit 2（fail-closed） |
 * | 扫描根失效（无 error 模块） | 空 | exit 2（不得静默当绿） |
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(
  import.meta.dir,
  '../../../scripts/lint-error-module-consumers.ts'
);

/** 被治理模块（`packages/infra/src/error/**`）里的一个样本文件 */
const MODULE_FILE = 'packages/infra/src/error/demo.ts';

/** 定义文件之外的消费者 */
const CONSUMER_FILE = 'app/src/useDemo.ts';

const SOURCE_ORPHAN =
  'export function demoHelper(): number {\n  return 1;\n}\n';
const SOURCE_DECL_DEPRECATED =
  '/**\n * 说明\n * @deprecated 观察期\n */\nexport function demoHelper(): number {\n  return 1;\n}\n';
const SOURCE_FILE_DEPRECATED =
  '/**\n * 模块说明\n * @deprecated 整模块未接线\n */\n\nexport function demoHelper(): number {\n  return 1;\n}\n';
const SOURCE_CONSUMER =
  "import { demoHelper } from '@openliri/infra/error';\n\nexport const x = demoHelper();\n";
const SOURCE_CONSUMER_COMMENT_ONLY =
  '// 这里只是提到 demoHelper，并不是消费者\n\nexport const x = 1;\n';

let baseDir = '';

beforeAll(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'liri-error-consumers-'));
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

/** 写基线（`files` 为各文件"零消费者且未标注"计数） */
function baselineFile(files: Record<string, number>): Record<string, string> {
  return {
    '.trae/architecture/error-module-consumers-baseline.json': `${JSON.stringify(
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

describe('lint:error-consumers --check 门禁自证', () => {
  it('导出有定义文件之外的消费者 ⇒ 放行', () => {
    const root = makeFixture('clean', {
      [MODULE_FILE]: SOURCE_ORPHAN,
      [CONSUMER_FILE]: SOURCE_CONSUMER,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('无新增');
    expect(code).toBe(0);
  }, 30_000);

  it('零消费者且未标注 ⇒ 阻断', () => {
    const root = makeFixture('regression', {
      [MODULE_FILE]: SOURCE_ORPHAN,
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('新增"零消费者且未标注"的导出');
    expect(code).toBe(1);
  }, 30_000);

  it('零消费者但声明级 @deprecated ⇒ 放行（观察期登记）', () => {
    const root = makeFixture('decl-deprecated', {
      [MODULE_FILE]: SOURCE_DECL_DEPRECATED,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('零消费者但文件头 @deprecated ⇒ 放行（整模块未接线）', () => {
    const root = makeFixture('file-deprecated', {
      [MODULE_FILE]: SOURCE_FILE_DEPRECATED,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('仅在注释里被提到 ⇒ 不算消费者（仍阻断）', () => {
    const root = makeFixture('comment-only', {
      [MODULE_FILE]: SOURCE_ORPHAN,
      [CONSUMER_FILE]: SOURCE_CONSUMER_COMMENT_ONLY,
      ...baselineFile({}),
    });
    expect(runCheck(root).code).toBe(1);
  }, 30_000);

  it('基线已登记同一计数 ⇒ 不阻断（存量冻结）', () => {
    const root = makeFixture('frozen', {
      [MODULE_FILE]: SOURCE_ORPHAN,
      ...baselineFile({ [MODULE_FILE]: 1 }),
    });
    expect(runCheck(root).code).toBe(0);
  }, 30_000);

  it('基线缺失 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-baseline', {
      [MODULE_FILE]: SOURCE_ORPHAN,
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('基线缺失');
    expect(code).toBe(2);
  }, 30_000);

  it('基线结构非法 ⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('bad-baseline', {
      [MODULE_FILE]: SOURCE_ORPHAN,
      '.trae/architecture/error-module-consumers-baseline.json': JSON.stringify(
        {
          version: 1,
          files: 'not-an-object',
        }
      ),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('fail-closed');
    expect(code).toBe(2);
  }, 30_000);

  it('扫描根失效（0 个 error 模块文件）⇒ fail-closed（exit 2）', () => {
    const root = makeFixture('no-source', {
      ...baselineFile({}),
    });
    const { code, output } = runCheck(root);
    expect(output).toContain('扫描根失效');
    expect(code).toBe(2);
  }, 30_000);
});
