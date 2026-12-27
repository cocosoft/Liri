/**
 * Issue #1174：媒体展示工具必须校验常规文件 + 媒体扩展名，
 * 非媒体文件/目录不得被复制进静态可访问的 imported/ 目录。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AudioPlayTool,
  ImageDisplayTool,
  VideoDisplayTool,
} from '@openliri/tool-media';
import { ImageUrlHelper } from '@openliri/tool-media/ImageUrlHelper';
import { resolveMediaDir } from '@openliri/infra/environment';

const ROOT = mkdtempSync(join(tmpdir(), 'media-display-type-'));
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function importedDirs(): string[] {
  // 工具包内的 MEDIA_IMAGES_ROOT 是模块加载期常量；测试隔离根切换后
  // 可能仍指向真实 ~/.pyapp，故同时检查/清理两个候选根。
  const bases = new Set<string>([
    resolveMediaDir(),
    join(homedir(), '.pyapp', 'media'),
  ]);
  return [...bases].flatMap((base) =>
    ['images', 'audio', 'video'].map((sub) => join(base, sub, 'imported'))
  );
}

function cleanupToken(token: string): void {
  for (const dir of importedDirs()) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.includes(token)) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }
}

function hasImportedWithToken(token: string): boolean {
  for (const dir of importedDirs()) {
    if (!existsSync(dir)) continue;
    if (readdirSync(dir).some((name) => name.includes(token))) return true;
  }
  return false;
}

function uniqueToken(prefix: string): string {
  return `issue1174-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

afterEach(() => {
  for (const token of [
    ...readdirSync(ROOT).filter((n) => n.startsWith('issue1174')),
  ]) {
    cleanupToken(token);
  }
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
});

describe('媒体展示工具文件类型校验（Issue #1174）', () => {
  it('image_display 拒绝 .txt 与目录，不复制进 imported', async () => {
    const token = uniqueToken('img-bad');
    const txt = join(ROOT, `${token}.txt`);
    writeFileSync(txt, 'TOP-SECRET');
    const dir = join(ROOT, `${token}-dir`);
    mkdirSync(dir, { recursive: true });

    const result = await new ImageDisplayTool().execute(
      { images: [txt, dir] },
      {} as never
    );

    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('not_found');
    expect(hasImportedWithToken(token)).toBe(false);
  });

  it('image_display 接受合法图片并返回静态 URL', async () => {
    const token = uniqueToken('img-ok');
    const png = join(ROOT, `${token}.png`);
    writeFileSync(png, TINY_PNG);

    const result = await new ImageDisplayTool().execute(
      { images: [png] },
      {} as never
    );

    expect(result.success).toBe(true);
    const data = result.data as { images: Array<{ url: string }> };
    expect(data.images[0].url).toContain('/v1/images/static/');
    expect(data.images[0].url).toContain(token);
    expect(hasImportedWithToken(token)).toBe(true);
  });

  it('audio_play 拒绝 .txt，接受 .mp3', async () => {
    const tokenBad = uniqueToken('audio-bad');
    const txt = join(ROOT, `${tokenBad}.txt`);
    writeFileSync(txt, 'TOP-SECRET');
    const bad = await new AudioPlayTool().execute(
      { audios: [txt] },
      {} as never
    );
    expect(bad.success).toBe(false);
    expect(bad.failureKind).toBe('not_found');
    expect(hasImportedWithToken(tokenBad)).toBe(false);

    const tokenOk = uniqueToken('audio-ok');
    const mp3 = join(ROOT, `${tokenOk}.mp3`);
    writeFileSync(mp3, 'ID3-fake-audio-bytes');
    const ok = await new AudioPlayTool().execute(
      { audios: [mp3] },
      {} as never
    );
    expect(ok.success).toBe(true);
    const data = ok.data as { audios: Array<{ url: string }> };
    expect(data.audios[0].url).toContain('/v1/audio/static/');
    expect(hasImportedWithToken(tokenOk)).toBe(true);
  });

  it('video_display 拒绝 .txt，接受 .mp4', async () => {
    const tokenBad = uniqueToken('video-bad');
    const txt = join(ROOT, `${tokenBad}.txt`);
    writeFileSync(txt, 'TOP-SECRET');
    const bad = await new VideoDisplayTool().execute(
      { videos: [txt] },
      {} as never
    );
    expect(bad.success).toBe(false);
    expect(bad.failureKind).toBe('not_found');
    expect(hasImportedWithToken(tokenBad)).toBe(false);

    const tokenOk = uniqueToken('video-ok');
    const mp4 = join(ROOT, `${tokenOk}.mp4`);
    writeFileSync(mp4, 'fake-mp4-bytes');
    const ok = await new VideoDisplayTool().execute(
      { videos: [mp4] },
      {} as never
    );
    expect(ok.success).toBe(true);
    const data = ok.data as { videos: Array<{ url: string }> };
    expect(data.videos[0].url).toContain('/v1/videos/static/');
    expect(hasImportedWithToken(tokenOk)).toBe(true);
  });

  it('ImageUrlHelper.looksLikeImagePath 支持 bmp/svg 且拒绝 txt', () => {
    expect(ImageUrlHelper.looksLikeImagePath('/a/b.bmp')).toBe(true);
    expect(ImageUrlHelper.looksLikeImagePath('/a/b.svg')).toBe(true);
    expect(ImageUrlHelper.looksLikeImagePath('/a/b.txt')).toBe(false);
  });
});
