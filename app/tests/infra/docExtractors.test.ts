// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 文档抽取器（PPTX / OFD）与零依赖 ZIP 读取（2026-12-13，方案 D-2 第 4 步）
 *
 * 覆盖点：
 * - `ZipArchive`：store / deflate 两条解压路径、条目缺失、非 zip、不支持的压缩方法；
 * - `extractSlideText`：`<a:p>` 分段（同段多 run 不得换行）、实体解码、注释剔除；
 * - `extractOfdPageText`：命名空间前缀容忍、空页返回空串；
 * - 两个抽取器：页序（slide10 排在 slide2 之后、Page_10 排在 Page_2 之后）与
 *   「容器内没有任何页」时的可行动报错。
 *
 * 合成 zip 由本文件内 `buildZip` 生成：仓库内没有 pptx/ofd fixture，也避免把
 * 二进制样本提交进测试目录。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  PptxExtractor,
  extractSlideText,
} from '@openliri/infra/media/doc/PptxExtractor';
import {
  OfdExtractor,
  extractOfdPageText,
} from '@openliri/infra/media/doc/OfdExtractor';
import { buildPagedDocument } from '@openliri/infra/media/doc/pages';

interface ZipSource {
  name: string;
  data: Buffer;
  /** zip 压缩方法；默认 deflate */
  method?: number;
}

/** 构造最小可用 zip（无 data descriptor、无 extra、不写 CRC） */
function buildZip(sources: readonly ZipSource[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const source of sources) {
    const method = source.method ?? 8;
    const payload = method === 0 ? source.data : deflateRawSync(source.data);
    const name = Buffer.from(source.name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(source.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(source.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, payload);
    centrals.push(central, name);
    offset += local.length + name.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sources.length, 8);
  eocd.writeUInt16LE(sources.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

describe('ZipArchive · 零依赖 ZIP 读取', () => {
  it('store 与 deflate 两种压缩方法都能解出原文', () => {
    const zip = ZipArchive.open(
      buildZip([
        { name: 'stored.txt', data: Buffer.from('直接存储'), method: 0 },
        { name: 'deflated.txt', data: Buffer.from('压缩存储') },
      ])
    );

    expect(zip.names()).toEqual(['stored.txt', 'deflated.txt']);
    expect(zip.readText('stored.txt')).toBe('直接存储');
    expect(zip.readText('deflated.txt')).toBe('压缩存储');
  });

  it('读取不存在的条目抛错（不返回空 Buffer）', () => {
    const zip = ZipArchive.open(
      buildZip([{ name: 'a.xml', data: Buffer.from('<a/>') }])
    );
    expect(() => zip.read('b.xml')).toThrow('zip 内不存在条目：b.xml');
  });

  it('非 zip 输入抛错', () => {
    expect(() => ZipArchive.open(Buffer.from('这不是 zip 文件的内容'))).toThrow(
      '不是有效的 zip'
    );
  });

  it('不支持的压缩方法抛错并指明条目', () => {
    const zip = ZipArchive.open(
      buildZip([{ name: 'weird.bin', data: Buffer.from('x'), method: 12 }])
    );
    expect(() => zip.read('weird.bin')).toThrow(
      '不支持的 zip 压缩方法 12（weird.bin）'
    );
  });
});

describe('PPTX · 幻灯片文本解析', () => {
  it('同一段内的多个 run 拼接为一行，段落之间换行', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:p><a:r><a:t>新型电</a:t></a:r><a:r><a:t>网数字员工</a:t></a:r></a:p>
        <a:p><a:r><a:t>广州实践白皮书</a:t></a:r></a:p>
      </p:sld>`;
    expect(extractSlideText(xml)).toBe('新型电网数字员工\n广州实践白皮书');
  });

  it('实体解码与注释剔除', () => {
    const xml = `<a:p><a:t>A&amp;B &lt;c&gt;</a:t></a:p><!-- <a:p><a:t>注释不该出现</a:t></a:p> -->`;
    expect(extractSlideText(xml)).toBe('A&B <c>');
  });

  it('没有 <a:t> 的占位段落不产出空行', () => {
    const xml = `<a:p><a:pPr/></a:p><a:p><a:r><a:t>正文</a:t></a:r></a:p>`;
    expect(extractSlideText(xml)).toBe('正文');
  });
});

describe('OFD · 页文本解析', () => {
  it('容忍命名空间前缀，按出现顺序取 TextCode', () => {
    const xml = `<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">
      <ofd:Content>
        <ofd:TextObject><ofd:TextCode X="10" Y="20">第一行</ofd:TextCode></ofd:TextObject>
        <ofd:TextObject><ofd:TextCode>第二行</ofd:TextCode></ofd:TextObject>
      </ofd:Content>
    </ofd:Page>`;
    expect(extractOfdPageText(xml)).toBe('第一行\n第二行');
  });

  it('无文本的整页（扫描页）返回空串', () => {
    const xml = `<ofd:Page><ofd:Content><ofd:ImageObject/></ofd:Content></ofd:Page>`;
    expect(extractOfdPageText(xml)).toBe('');
  });
});

describe('分页 IR · buildPagedDocument', () => {
  it('页间以空行连接，locators 覆盖全文行号', () => {
    const doc = buildPagedDocument('a.pptx', '.pptx', [
      '第一页\n第二行',
      '第二页',
    ]);
    expect(doc.text).toBe('第一页\n第二行\n\n第二页');
    expect(doc.pagesText).toEqual(['第一页\n第二行', '第二页']);
    expect(doc.locators).toEqual([
      { lineStart: 1, lineEnd: 2, page: 1 },
      { lineStart: 5, lineEnd: 5, page: 2 },
    ]);
    expect(doc.meta).toEqual({ pageCount: 2, charCount: doc.text.length });
  });
});

describe('抽取器 · 页序与无效容器', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-extractors-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('PPTX 按 slideN 的数值升序（slide10 在 slide2 之后）', async () => {
    const path = join(dir, 'order.pptx');
    writeFileSync(
      path,
      buildZip([
        {
          name: 'ppt/slides/slide10.xml',
          data: Buffer.from('<a:p><a:t>第十页</a:t></a:p>'),
        },
        {
          name: 'ppt/slides/slide2.xml',
          data: Buffer.from('<a:p><a:t>第二页</a:t></a:p>'),
        },
      ])
    );

    const doc = await new PptxExtractor().extract(path);
    expect(doc.pagesText).toEqual(['第二页', '第十页']);
    expect(doc.meta.pageCount).toBe(2);
    expect(doc.ext).toBe('.pptx');
  });

  it('PPTX 内没有 slideN.xml 时抛可行动错误', async () => {
    const path = join(dir, 'broken.pptx');
    writeFileSync(
      path,
      buildZip([{ name: 'docProps/app.xml', data: Buffer.from('<a/>') }])
    );

    await expect(new PptxExtractor().extract(path)).rejects.toThrow(
      '未找到 ppt/slides/slideN.xml'
    );
  });

  it('OFD 按页目录序号升序（Page_10 在 Page_2 之后）', async () => {
    const path = join(dir, 'order.ofd');
    const page = (text: string) =>
      Buffer.from(
        `<ofd:Page><ofd:Content><ofd:TextCode>${text}</ofd:TextCode></ofd:Content></ofd:Page>`
      );
    writeFileSync(
      path,
      buildZip([
        { name: 'Doc_0/Pages/Page_10/Content.xml', data: page('第十页') },
        { name: 'Doc_0/Pages/Page_2/Content.xml', data: page('第二页') },
      ])
    );

    const doc = await new OfdExtractor().extract(path);
    expect(doc.pagesText).toEqual(['第二页', '第十页']);
    expect(doc.ext).toBe('.ofd');
  });

  it('OFD 内没有 Pages/<页>/Content.xml 时抛可行动错误', async () => {
    const path = join(dir, 'broken.ofd');
    writeFileSync(
      path,
      buildZip([{ name: 'OFD.xml', data: Buffer.from('<ofd/>') }])
    );

    await expect(new OfdExtractor().extract(path)).rejects.toThrow(
      '未找到 Pages/<页>/Content.xml'
    );
  });
});
