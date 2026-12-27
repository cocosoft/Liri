/**
 * Issue #1274：MediaUrlResolver 生成的展示 URL 必须对特殊字符文件名做 URL 编码，
 * 且可被静态路由 decodeURIComponent 还原为真实文件名。
 */
import { describe, it, expect } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAccessibleMediaUrl } from '@openliri/tool-media/MediaUrlResolver';

describe('MediaUrlResolver URL 编码（Issue #1274）', () => {
  it('媒体库内特殊字符文件名逐段编码', () => {
    const mediaRoot = join(tmpdir(), 'media-url-root');
    const filePath = join(mediaRoot, 'images', 'a#b?c% d中文.png');

    const url = resolveAccessibleMediaUrl(filePath, {
      mediaRoot,
      mediaPrefix: '/v1/images/static/media/',
    });

    expect(url).toBe(
      `/v1/images/static/media/images/${encodeURIComponent('a#b?c% d中文.png')}`
    );
  });

  it('extraRoots 内相对路径逐段编码', () => {
    const extraRoot = join(tmpdir(), 'media-url-extra');
    const filePath = join(extraRoot, 'sub', 'a b.png');

    const url = resolveAccessibleMediaUrl(filePath, {
      mediaRoot: join(tmpdir(), 'media-url-other-root'),
      mediaPrefix: '/v1/images/static/media/',
      extraRoots: [{ root: extraRoot, prefix: '/v1/images/static/' }],
    });

    expect(url).toBe('/v1/images/static/sub/a%20b.png');
  });

  it('外部文件复制到 imported 后 URL 可还原真实落盘文件名', () => {
    const work = mkdtempSync(join(tmpdir(), 'media-url-enc-'));
    try {
      const srcDir = join(work, 'src');
      mkdirSync(srcDir, { recursive: true });
      const src = join(srcDir, 'my #1 图.png');
      writeFileSync(src, Buffer.from('x'));
      const mediaRoot = join(work, 'media');

      const url = resolveAccessibleMediaUrl(src, {
        mediaRoot,
        mediaPrefix: '/v1/images/static/media/',
      });

      const prefix = '/v1/images/static/media/imported/';
      expect(url.startsWith(prefix)).toBe(true);
      const encodedName = url.slice(prefix.length);
      expect(encodedName).not.toContain('#');
      expect(encodedName).not.toContain(' ');
      const decoded = decodeURIComponent(encodedName);
      expect(decoded.endsWith('__my #1 图.png')).toBe(true);
      expect(readdirSync(join(mediaRoot, 'imported'))).toContain(decoded);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
