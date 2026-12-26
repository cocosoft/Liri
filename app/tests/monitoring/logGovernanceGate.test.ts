/**
 * 日志治理门禁（T2-6）：防未脱敏写入 / 直连 fetch / 绕过统一查询与弹窗基础件。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..');
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8');

describe('日志治理门禁', () => {
  test('Logger 先对象级脱敏再写内存/回调（禁止未脱敏内存写入）', () => {
    const src = read('packages/infra/src/monitoring/logs/Logger.ts');
    const redactIdx = src.indexOf(
      'const safeEntry = logRedact.redactJsonValue(logEntry)'
    );
    const appendIdx = src.indexOf('appendLogEntry(safeEntry)');
    const handlerIdx = src.indexOf('handler(safeEntry)');
    expect(redactIdx).toBeGreaterThan(-1);
    expect(appendIdx).toBeGreaterThan(redactIdx);
    expect(handlerIdx).toBeGreaterThan(redactIdx);
    expect(src).not.toContain('appendLogEntry(logEntry)');
    expect(src).not.toContain('handler(logEntry)');
  });

  test('前端日志相关服务/存储禁止直连 fetch（走统一 http/Tauri 鉴权）', () => {
    const files = [
      'client/src/services/monitorService.ts',
      'client/src/services/securityService.ts',
      'client/src/utils/logStore.ts',
      'client/src/hooks/useLogQuery.ts',
    ];
    for (const rel of files) {
      expect(read(rel), `${rel} 禁止直连 fetch`).not.toMatch(/\bfetch\s*\(/);
    }
  });

  test('系统日志页统一经 useLogQuery/LogDialog/LogToolbar，详情弹窗走共享 LogDialog', () => {
    const page = read('client/src/components/views/LogViewerPage.tsx');
    expect(page).toContain('useLogQuery');
    expect(page).toContain('LogDialog');
    expect(page).toContain('LogToolbar');

    for (const rel of [
      'client/src/components/common/LogViewer.tsx',
      'client/src/components/views/LogViewerPage.tsx',
      'client/src/components/ChatArea/SessionDetailModal.tsx',
      'client/src/components/Cron/RunLogDetailModal.tsx',
    ]) {
      expect(read(rel), `${rel} 应复用 LogDialog`).toContain('LogDialog');
    }
  });

  test('前端日志存储在落盘前完成脱敏（结构守卫）', () => {
    const store = read('client/src/utils/logStore.ts');
    expect(store).toMatch(/redactString\(/);
    expect(store.indexOf('redactString(')).toBeLessThan(
      store.lastIndexOf('localStorage.setItem')
    );
  });
});
