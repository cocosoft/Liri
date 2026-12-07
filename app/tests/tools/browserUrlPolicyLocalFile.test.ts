/**
 * browser 本地文件预览策略（2026-12-07）
 *
 * 背景：会话里模型生成 HTML 交付物后，`browser` 一律拒绝 `file://`，无法自检渲染。
 * 现改为**显式开启 + 目录白名单**：
 * ① 默认仍拒绝（不改变既有安全姿态）；
 * ② 开启后仅允许 `localFileRoots` 内的真实文件（realpath 防逃逸）；
 * ③ 目录外 / 不存在 ⇒ 结构化拒绝。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'bun:test';

import {
  assertUrlAllowed,
  resolveBrowserDriverConfig,
} from '@openliri/tool-browser';

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFile(dir: string, name = 'report.html'): string {
  const file = join(dir, name);
  writeFileSync(file, '<html><body>ok</body></html>', 'utf-8');
  return file;
}

describe('browser file:// 策略', () => {
  it('默认拒绝 file://，并提示开启方式', () => {
    const dir = tempDir('browser-local-');
    const file = makeFile(dir);
    const config = resolveBrowserDriverConfig({ allowLocalFiles: false });
    expect(() => assertUrlAllowed(pathToFileURL(file).href, config)).toThrow(
      /BROWSER_ALLOW_LOCAL_FILES/
    );
  });

  it('显式开启 + 根目录内 ⇒ 允许', () => {
    const dir = tempDir('browser-local-');
    const file = makeFile(dir);
    const config = resolveBrowserDriverConfig({
      allowLocalFiles: true,
      localFileRoots: [dir],
    });
    const parsed = assertUrlAllowed(pathToFileURL(file).href, config);
    expect(parsed.protocol).toBe('file:');
  });

  it('显式开启但文件在根目录外 ⇒ 拒绝', () => {
    const root = tempDir('browser-root-');
    const outside = tempDir('browser-outside-');
    const file = makeFile(outside);
    const config = resolveBrowserDriverConfig({
      allowLocalFiles: true,
      localFileRoots: [root],
    });
    expect(() => assertUrlAllowed(pathToFileURL(file).href, config)).toThrow(
      /不在允许目录内/
    );
  });

  it('显式开启但文件不存在 ⇒ 拒绝（不把不存在当可预览）', () => {
    const dir = tempDir('browser-local-');
    const config = resolveBrowserDriverConfig({
      allowLocalFiles: true,
      localFileRoots: [dir],
    });
    const missing = pathToFileURL(join(dir, 'missing.html')).href;
    expect(() => assertUrlAllowed(missing, config)).toThrow(/不存在/);
  });
});
