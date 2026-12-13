/**
 * 诊断包最小版（T3，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §5
 * 覆盖验收：
 *  - C1：`collectDiagnostics()` 恰好 9 个顶层字段
 *  - C2：`exportDiagnosticsZip()` 产出 ≤ 64KB、解压后单文件 `diagnostics.json`
 *  - C3：`flags.json` 写 `{"someFeature": false}` ⇒ 该开关关闭、其余不受影响
 *  - C4：伪造 API key 不进诊断包（脱敏）
 *  - C5：全程只读本地文件（无网络调用；断网语义等价）
 *
 * ⚠️ 用 `setUserDataDirOverride()` 把 `~/.pyapp` 重定向到系统临时目录，不触碰真实数据。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import AdmZip from 'adm-zip';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { CURRENT_SCHEMA_VERSION } from '@openliri/infra/memory/types/MemoryMetadata';
import {
  collectDiagnostics,
  exportDiagnosticsZip,
  redactDiagnosticText,
} from '@modules/runtime/diagnostics.js';
import {
  getAllFeatureFlags,
  isFeatureEnabled,
} from '@modules/runtime/featureFlags.js';

const createdDirs: string[] = [];
let home = '';

const FAKE_KEY = 'sk-ABCDEFGHIJKLMNOPQRSTUV';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'diagnostics-'));
  createdDirs.push(home);
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(null);
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

/** 写入一条含密钥/用户名的 ERROR 日志 + 一份 v2 记忆 */
function seedLocalState(): void {
  // 数据根 = `<pyappHome>/data`（resolveDataDir 口径）
  const dataDir = join(home, 'data');
  const logsDir = join(dataDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'app.log'),
    [
      JSON.stringify({
        timestamp: '2026-12-14T00:00:00.000Z',
        level: 'info',
        message: '无关的信息行',
      }),
      JSON.stringify({
        timestamp: '2026-12-14T00:00:01.000Z',
        level: 'error',
        message: `读取失败 C:\\Users\\alice\\secret.txt key=${FAKE_KEY} token Bearer abc.def`,
        meta: { code: 'E_TEST' },
      }),
      '',
    ].join('\n'),
    'utf-8'
  );

  const memoryGlobal = join(dataDir, 'memory', 'global');
  mkdirSync(memoryGlobal, { recursive: true });
  writeFileSync(
    join(memoryGlobal, 'm1.md'),
    [
      '---',
      'name: m1',
      `schemaVersion: ${CURRENT_SCHEMA_VERSION}`,
      '---',
      '',
      '正文',
    ].join('\n'),
    'utf-8'
  );
}

describe('诊断包（T3）', () => {
  it('C1：恰好 9 个顶层字段，且迁移状态/记忆版本/updater 如实', async () => {
    seedLocalState();

    const bundle = await collectDiagnostics();

    expect(Object.keys(bundle).sort()).toEqual(
      [
        'appVersion',
        'buildCommit',
        'runtime',
        'memorySchemaVersion',
        'migrationState',
        'lastError',
        'lastBackupPath',
        'updater',
        'featureFlags',
      ].sort()
    );
    expect(bundle.migrationState).toBe('ok');
    expect(bundle.updater).toBe('disabled');
    expect(bundle.memorySchemaVersion).toEqual({
      current: CURRENT_SCHEMA_VERSION,
      observed: CURRENT_SCHEMA_VERSION,
    });
    expect(bundle.buildCommit.length).toBeGreaterThan(0);
  });

  it('C4：最近错误已脱敏（无 API key / Bearer / 用户名段）', async () => {
    seedLocalState();

    const bundle = await collectDiagnostics();
    const lastError = bundle.lastError;

    expect(lastError).not.toBeNull();
    expect(lastError!.code).toBe('E_TEST');
    expect(lastError!.message).not.toContain(FAKE_KEY);
    expect(lastError!.message).not.toContain('Bearer abc.def');
    expect(lastError!.message).not.toContain('alice');
    expect(lastError!.message).toContain('sk-***');
    expect(lastError!.message).toContain('<user>');
    expect(lastError!.message.length).toBeLessThanOrEqual(500);
  });

  it('C4：超长文本截断到 500 字符', () => {
    expect(redactDiagnosticText('x'.repeat(1000)).length).toBe(500);
  });

  it('C2/C5：zip ≤ 64KB、单文件 JSON，且不含密钥', async () => {
    seedLocalState();
    const outDir = join(home, 'diagnostics-out');

    const zipPath = await exportDiagnosticsZip(undefined, outDir);

    expect(existsSync(zipPath)).toBe(true);
    expect(statSync(zipPath).size).toBeLessThanOrEqual(64 * 1024);

    const entries = new AdmZip(zipPath).getEntries();
    expect(entries.map((e) => e.entryName)).toEqual(['diagnostics.json']);
    const json = entries[0]!.getData().toString('utf-8');
    expect(json).not.toContain(FAKE_KEY);
    expect(JSON.parse(json).appVersion).toBeTruthy();
  });

  it('C3：flags.json 可关闭单个功能，其余不受影响', async () => {
    writeFileSync(
      join(home, 'flags.json'),
      JSON.stringify({ diagnosticsZip: false }),
      'utf-8'
    );

    expect(getAllFeatureFlags()).toEqual({ diagnosticsZip: false });
    expect(isFeatureEnabled('diagnosticsZip')).toBe(false);
    expect(isFeatureEnabled('otherFeature')).toBe(true);

    // 该开关的唯一生产消费方：zip 导出关闭，JSON 收集不受影响
    await expect(
      exportDiagnosticsZip(undefined, join(home, 'zip-off'))
    ).rejects.toThrow('diagnosticsZip=false');
    const bundle = await collectDiagnostics();
    expect(bundle.featureFlags).toEqual({ diagnosticsZip: false });
  });
});
