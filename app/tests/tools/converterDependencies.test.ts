// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 转换器依赖收敛回归（2026-12-18，T-01 / D-01 / D-02）
 *
 * 背景：`PptxConverter` / `ZipConverter` / `EpubConverter` 曾在模块加载时
 * `require('adm-zip')`，但 `packages/tool-office` 未声明该依赖 ⇒ 真机
 * `file_read(.pptx)` 5/5 失败（`缺少可选依赖 adm-zip`）。
 * 现改为 infra 零依赖 `ZipArchive`；rss/msg/audio 缺依赖时显式 `UNSUPPORTED_FORMAT`，
 * 不再在运行时抛 `MISSING_DEPENDENCY`。
 */
import { describe, expect, it } from 'bun:test';
import { AppError, ErrorCodes } from '@openliri/infra/error';
import { PptxConverter } from '@openliri/tool-office/converter/converters/PptxConverter';
import { ZipConverter } from '@openliri/tool-office/converter/converters/ZipConverter';
import { setZipConverterEngine } from '@openliri/tool-office/converter/converters/ZipConverter';
import { EpubConverter } from '@openliri/tool-office/converter/converters/EpubConverter';
import { RssConverter } from '@openliri/tool-office/converter/converters/RssConverter';
import { OutlookMsgConverter } from '@openliri/tool-office/converter/converters/OutlookMsgConverter';
import { AudioConverter } from '@openliri/tool-office/converter/converters/AudioConverter';
import type { ConversionContext } from '@openliri/tool-office/converter/engine/types';
import { buildZip } from '../fixtures/zipBuilder';

function contextFor(
  extension: string,
  content: Buffer,
  mimeType = 'application/octet-stream'
): ConversionContext {
  return {
    fileInfo: {
      path: `fixture${extension}`,
      extension,
      mimeType,
      size: content.length,
    },
    content,
  };
}

describe('PptxConverter · 零依赖 ZipArchive', () => {
  it('最小 pptx 夹具转换成功（不再 require adm-zip）', async () => {
    const pptx = buildZip([
      {
        name: 'ppt/slides/slide1.xml',
        data: Buffer.from(
          '<p:sld><a:p><a:r><a:t>第一页标题</a:t></a:r></a:p></p:sld>'
        ),
      },
      {
        name: 'ppt/slides/slide2.xml',
        data: Buffer.from(
          '<p:sld><a:p><a:r><a:t>A&amp;B</a:t></a:r></a:p></p:sld>'
        ),
      },
    ]);

    const result = await new PptxConverter().convert(contextFor('.pptx', pptx));
    expect(result.markdown).toContain('## 幻灯片 1');
    expect(result.markdown).toContain('第一页标题');
    expect(result.markdown).toContain('A&B');
  });
});

describe('ZipConverter · 零依赖 ZipArchive', () => {
  it('列出并转换非目录条目，跳过目录条目', async () => {
    setZipConverterEngine(async (_fileInfo, buffer) => ({
      markdown: buffer.toString('utf8'),
    }));
    const zip = buildZip([
      { name: 'dir/', data: Buffer.alloc(0), method: 0 },
      { name: 'dir/a.txt', data: Buffer.from('甲文件') },
    ]);

    const result = await new ZipConverter().convert(contextFor('.zip', zip));
    expect(result.markdown).toContain('## 文件: dir/a.txt');
    expect(result.markdown).toContain('甲文件');
    expect(result.markdown).not.toContain('## 文件: dir/\n\n');
  });
});

describe('EpubConverter · 零依赖 ZipArchive', () => {
  it('读取元数据与 spine 内容', async () => {
    const epub = buildZip([
      {
        name: 'META-INF/container.xml',
        data: Buffer.from(
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: Buffer.from(
          '<package><metadata><dc:title>样本书</dc:title><dc:creator>作者甲</dc:creator></metadata>' +
            '<manifest><item id="ch1" href="ch1.xhtml"/></manifest>' +
            '<spine><itemref idref="ch1"/></spine></package>'
        ),
      },
      {
        name: 'OEBPS/ch1.xhtml',
        data: Buffer.from(
          '<html><body><h1>第一章</h1><p>正文内容</p></body></html>'
        ),
      },
    ]);

    const result = await new EpubConverter().convert(contextFor('.epub', epub));
    expect(result.markdown).toContain('样本书');
    expect(result.markdown).toContain('第一章');
    expect(result.markdown).toContain('正文内容');
  });
});

describe('rss / msg / audio · 缺依赖时显式不支持，不抛 MISSING_DEPENDENCY', () => {
  const cases: Array<{
    name: string;
    ext: string;
    converter: { convert(ctx: ConversionContext): Promise<unknown> };
  }> = [
    { name: 'rss', ext: '.rss', converter: new RssConverter() },
    { name: 'msg', ext: '.msg', converter: new OutlookMsgConverter() },
    { name: 'audio', ext: '.mp3', converter: new AudioConverter() },
  ];

  for (const item of cases) {
    it(`${item.name}: 要么转换成功，要么抛 UNSUPPORTED_FORMAT`, async () => {
      let caught: unknown;
      try {
        await item.converter.convert(
          contextFor(item.ext, Buffer.from('fixture'))
        );
      } catch (e) {
        caught = e;
      }
      if (caught) {
        expect(caught).toBeInstanceOf(AppError);
        expect((caught as AppError).code).toBe(
          String(ErrorCodes.UNSUPPORTED_FORMAT.code)
        );
        expect((caught as AppError).message).not.toContain(
          'MISSING_DEPENDENCY'
        );
      }
    });
  }
});
