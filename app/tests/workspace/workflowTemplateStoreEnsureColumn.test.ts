/**
 * WorkflowTemplateStore 迁移错误不吞、失败后可重试回归（issue #2547）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '@openliri/infra/external';
import { WorkflowTemplateStore } from '../../src/workspace/WorkflowTemplateStore';

describe('WorkflowTemplateStore ensureColumn 错误传播（issue #2547）', () => {
  it('非重复列 ALTER 错误使 init 失败，修复后可重试成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-store-migrate-err-'));
    const store = new WorkflowTemplateStore(
      join(dir, `templates-${randomUUID().slice(0, 6)}.db`)
    );

    const originalRun = Database.prototype.run;
    let injected = false;
    (
      Database.prototype as unknown as {
        run: (...args: unknown[]) => unknown;
      }
    ).run = function (this: Database, ...args: unknown[]) {
      const sql = args[0];
      const callback = args[args.length - 1];
      if (
        typeof sql === 'string' &&
        sql.includes('ADD COLUMN policy') &&
        typeof callback === 'function'
      ) {
        injected = true;
        (callback as (err: Error) => void).call(
          this,
          new Error('disk I/O error')
        );
        return this;
      }
      return (originalRun as unknown as (...a: unknown[]) => unknown).apply(
        this,
        args
      );
    };

    try {
      await expect(store.init()).rejects.toThrow(/disk I\/O error/);
    } finally {
      (
        Database.prototype as unknown as {
          run: (...args: unknown[]) => unknown;
        }
      ).run = originalRun as unknown as (...args: unknown[]) => unknown;
    }
    expect(injected).toBe(true);

    try {
      await store.init();
      expect(await store.list()).toEqual([]);
    } finally {
      store.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响断言
      }
    }
  });
});
