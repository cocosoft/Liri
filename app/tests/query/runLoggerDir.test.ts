/**
 * 2026-12-08：RunLogger 自定义目录回归。
 *
 * 真机（session_mxene16h360a2fef4b）：trace 写入报
 * `ENOENT ... \temp\taor-result-budget-*\run-logs\2026-12-08.jsonl`。
 * 根因：`_ensureDir()` 建 `this.dir`，`_appendToFile()` 却固定写默认
 * `resolveDataDir()/run-logs` ⇒ 建 A 目录、写 B 目录。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunLogger } from '@modules/query/RunLogger';
import { formatApplicationDateKey } from '@openliri/infra/config';

describe('RunLogger 自定义目录', () => {
  it('构造时传 dir ⇒ trace 写入该目录（不再走默认 run-logs）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runlogger-dir-'));
    try {
      const logger = new RunLogger(dir);
      await logger.recordTrace({
        type: 'tool',
        runId: 'run-test',
        sessionId: 's-test',
        ts: new Date().toISOString(),
        name: 'grep',
        status: 'ok',
      });

      const today = formatApplicationDateKey();
      const file = join(dir, `${today}.jsonl`);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf-8')).toContain('"runId":"run-test"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
