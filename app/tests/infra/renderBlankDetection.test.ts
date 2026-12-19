/**
 * OFF-21（2026-12-19）：渲染页空白/透明检测回归。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSharp } from '@openliri/infra/utils/externalDeps';
import { detectBlankRenderedImage } from '@openliri/infra/media/doc/renderService';

describe('渲染页空白/透明检测（OFF-21）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'render-blank-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('纯白页 / 全透明页判为空白；有内容页不判空白；不可读返回 null', async () => {
    const sharp = loadSharp();
    const white = join(dir, 'white.png');
    const transparent = join(dir, 'transparent.png');
    const colored = join(dir, 'colored.png');

    await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .png()
      .toFile(white);
    await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toFile(transparent);
    await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 20, g: 20, b: 20, alpha: 1 },
      },
    })
      .png()
      .toFile(colored);

    expect(await detectBlankRenderedImage(white)).toBe(true);
    expect(await detectBlankRenderedImage(transparent)).toBe(true);
    expect(await detectBlankRenderedImage(colored)).toBe(false);
    expect(await detectBlankRenderedImage(join(dir, 'missing.png'))).toBeNull();
  });
});
