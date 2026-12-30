/**
 * shadowScanner 重复缺失状态不再 output 日志回归（issue #2607）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  resetShadowScannerWarnState,
  scanSessionShadow,
} from '@modules/session/kernel/SessionShadowScanner';

const dirs: string[] = [];
afterEach(() => {
  resetShadowScannerWarnState();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('shadowScanner 日志去重（issue #2607）', () => {
  it('同一会话重复 missing-kernel 扫描不重复输出 debug/warn', async () => {
    resetShadowScannerWarnState();
    const dir = mkdtempSync(join(tmpdir(), 'shadow-dedupe-'));
    dirs.push(dir);
    const legacyPath = join(dir, 'messages.jsonl');
    writeFileSync(
      legacyPath,
      `${JSON.stringify({ id: 'u1', role: 'user', content: 'hi', timestamp: 1 })}\n`
    );
    const port = new JsonlSessionPersistence(join(dir, 'kernel'));
    const logger = getLogger('session:kernel:shadowScanner');
    const debugSpy = spyOn(logger, 'debug').mockImplementation(() => {});
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        const r = await scanSessionShadow({
          sessionId: 's-noisy',
          legacyFilePath: legacyPath,
          port,
        });
        expect(r.status).toBe('missing-kernel');
      }
      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      debugSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
