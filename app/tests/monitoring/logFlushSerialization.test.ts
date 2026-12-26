import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { Logger, flush, flushFile } from '@openliri/infra/monitoring';

describe('Logger 文件写入串行化', () => {
  it('flushFile 等待缓冲落盘并保持写入顺序', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pyapp-log-flush-'));
    const file = join(dir, 'serial.log');
    try {
      const logger = new Logger({
        module: 'test:flush',
        consoleOutput: false,
        fileOutput: true,
        logFile: file,
        format: 'json',
      });
      logger.info('first-entry');
      logger.info('second-entry');
      await flushFile(file);
      const lines = readFileSync(file, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('first-entry');
      expect(lines[1]).toContain('second-entry');
      await flush();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
