/**
 * B1+ 回归锁：渠道源码不得再出现默认 `dmPolicy: 'open'`（逐渠道已收紧为 allowlist）
 */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const CHANNELS_SRC = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'packages',
  'channels',
  'src',
  'channels'
);

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('B1+ 渠道默认 DM 策略收紧', () => {
  it('渠道源码中不再出现 dmPolicy: open', () => {
    const files = listTsFiles(CHANNELS_SRC);
    const offenders = files.filter((file) => {
      const content = readFileSync(file, 'utf-8');
      return /dmPolicy:\s*'open'/.test(content);
    });
    expect(offenders).toEqual([]);
  });

  it('渠道与 HTTP 入口不再以 open 兜底 dmPolicy', () => {
    const appSrc = join(import.meta.dir, '..', '..', 'src');
    const files = [...listTsFiles(CHANNELS_SRC), ...listTsFiles(appSrc)];
    const offenders = files.filter((file) => {
      const content = readFileSync(file, 'utf-8');
      return /dmPolicy\s*\?\?\s*'open'/.test(content);
    });
    expect(offenders).toEqual([]);
  });

  it('至少 15 个渠道安全适配器显式声明 allowlist', () => {
    const files = listTsFiles(CHANNELS_SRC);
    const allowlisted = files.filter((file) => {
      const content = readFileSync(file, 'utf-8');
      return /dmPolicy:\s*'allowlist'/.test(content);
    });
    expect(allowlisted.length).toBeGreaterThanOrEqual(15);
  });
});
