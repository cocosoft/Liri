import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { productEnvKey } from '@openliri/kernel';
import { MonitoringService } from '@openliri/infra/monitoring';

const DATA_ENV_KEY = productEnvKey('DATA_DIR');

describe('日志轮转并发写入', () => {
  let tempDir: string;
  let previousDataDir: string | undefined;
  let originalRename: typeof fs.promises.rename;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'monitor-rotate-'));
    mkdirSync(join(tempDir, 'logs'), { recursive: true });
    previousDataDir = process.env[DATA_ENV_KEY];
    process.env[DATA_ENV_KEY] = tempDir;
    originalRename = fs.promises.rename;
  });

  afterEach(() => {
    fs.promises.rename = originalRename;
    if (previousDataDir === undefined) delete process.env[DATA_ENV_KEY];
    else process.env[DATA_ENV_KEY] = previousDataDir;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('轮转后无后续写入时 app.log 仍存在且为空（避免诊断误报）', async () => {
    const logsDir = join(tempDir, 'logs');
    const logPath = join(logsDir, 'app.log');
    writeFileSync(logPath, 'old-log-content-exceeds-limit\n');

    const service = new MonitoringService({
      maxLogSize: 5,
      maxRotatedLogs: 10,
    });
    await (service as unknown as { rotateLogs(): Promise<void> }).rotateLogs();

    const names = readdirSync(logsDir);
    expect(names.some((name) => name.startsWith('app.log.'))).toBe(true);
    expect(names).toContain('app.log');
    expect(readFileSync(logPath, 'utf-8')).toBe('');
  });

  it('rename 后并发写入的新日志不会被轮转清空', async () => {
    const logsDir = join(tempDir, 'logs');
    const logPath = join(logsDir, 'app.log');
    writeFileSync(logPath, 'old-log-content-exceeds-limit\n');

    // 模拟 rename 完成后、原实现 writeFile('') 之前，Logger 并发 append 到新文件。
    fs.promises.rename = async (from, to) => {
      await originalRename(from, to);
      appendFileSync(logPath, 'concurrent-new-log\n');
    };

    const service = new MonitoringService({
      maxLogSize: 5,
      maxRotatedLogs: 10,
    });
    await (service as unknown as { rotateLogs(): Promise<void> }).rotateLogs();

    const names = readdirSync(logsDir);
    expect(names.some((name) => name.startsWith('app.log.'))).toBe(true);
    expect(readFileSync(logPath, 'utf-8')).toContain('concurrent-new-log');
  });
});
