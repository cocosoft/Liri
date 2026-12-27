/**
 * Issue #1215：运行期切换数据目录（setUserDataDirOverride）后，
 * 媒体根目录/路径白名单/展示工具必须即时跟随新根，而不是停留在模块加载期旧值。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ImageDisplayTool,
  getManagedMediaAllowedDirs,
  resolveSafePath,
} from '@openliri/tool-media';
import {
  getUserDataDirOverride,
  resolveAttachmentsDir,
  resolveImageRoots,
  resolveImagesRoot,
  resolveMediaImagesRoot,
  resolveOutputDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

const originalOverride = getUserDataDirOverride();
const createdDirs: string[] = [];
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  setUserDataDirOverride(originalOverride);
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('媒体根目录运行期动态解析（Issue #1215）', () => {
  it('MediaPathGuard 白名单跟随数据目录切换，旧根不再放行', () => {
    const dirA = makeDir('media-dyn-a-');
    const dirB = makeDir('media-dyn-b-');

    setUserDataDirOverride(dirA);
    expect(getManagedMediaAllowedDirs()).toContain(resolveOutputDir());
    expect(resolveSafePath(join(dirA, 'media', 'ok.png')).valid).toBe(true);

    setUserDataDirOverride(dirB);
    expect(getManagedMediaAllowedDirs()).toContain(resolveOutputDir());
    expect(resolveSafePath(join(dirB, 'media', 'ok.png')).valid).toBe(true);
    expect(resolveSafePath(join(dirA, 'media', 'ok.png')).valid).toBe(false);
  });

  it('mediaRoots 解析函数跟随 override 切换', () => {
    const dirA = makeDir('media-dyn-roots-a-');
    const dirB = makeDir('media-dyn-roots-b-');

    setUserDataDirOverride(dirA);
    expect(resolveImagesRoot()).toBe(join(dirA, 'output', 'images'));
    expect(resolveMediaImagesRoot()).toBe(join(dirA, 'media', 'images'));
    expect(resolveImageRoots()).toEqual([
      join(dirA, 'output', 'images'),
      join(dirA, 'media', 'images'),
      resolveAttachmentsDir(),
    ]);

    setUserDataDirOverride(dirB);
    expect(resolveImagesRoot()).toBe(join(dirB, 'output', 'images'));
    expect(resolveMediaImagesRoot()).toBe(join(dirB, 'media', 'images'));
  });

  it('image_display 使用当前媒体图片根，直接映射而非误复制到 imported', async () => {
    const home = makeDir('media-dyn-display-');
    setUserDataDirOverride(home);
    const imagesDir = join(home, 'media', 'images');
    mkdirSync(imagesDir, { recursive: true });
    const img = join(imagesDir, 'pic.png');
    writeFileSync(img, TINY_PNG);

    const result = await new ImageDisplayTool().execute(
      { images: [img] },
      {} as never
    );

    expect(result.success).toBe(true);
    const data = result.data as { images: Array<{ url: string }> };
    expect(data.images[0].url).toBe('/v1/images/static/media/pic.png');
  });
});
