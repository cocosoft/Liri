// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 零依赖 ZIP 读取（2026-12-13，供 PPTX / OFD 抽取器使用）
 *
 * ## 为什么自己实现
 * OOXML（docx/pptx/xlsx）与 OFD 都是 zip 容器。仓库里的 `adm-zip` 只声明在
 * **app 层**，infra 不能反向依赖它；`mammoth` 内置的 jszip 属传递依赖，
 * 直接引用会绕过依赖声明。而这里只需要「列出条目 + 解出单个条目」两件事，
 * 用 `node:zlib.inflateRawSync` 即可完成，不引入新安装负担。
 *
 * ## 支持范围（如实）
 * - 压缩方法：store(0) / deflate(8) —— OOXML 与 OFD 的生产者只用这两种；
 * - **不支持 zip64**（>4GB 或条目数 >65535）：命中即抛可行动错误，不静默截断；
 * - **不校验 CRC**：本模块只做读取，不做完整性验证；损坏文件由上层解析失败暴露。
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** 中央目录结尾签名 `PK\x05\x06` */
const EOCD_SIG = 0x06054b50;
/** 中央目录条目签名 `PK\x01\x02` */
const CD_SIG = 0x02014b50;
/** 本地文件头签名 `PK\x03\x04` */
const LFH_SIG = 0x04034b50;

/** EOCD 固定长度（不含注释） */
const EOCD_MIN_BYTES = 22;
/** EOCD 注释最大长度（uint16 上限） */
const EOCD_MAX_COMMENT = 0xffff;
/** 中央目录条目固定长度（不含文件名/extra/注释） */
const CD_MIN_BYTES = 46;
/** 本地文件头固定长度（不含文件名/extra） */
const LFH_MIN_BYTES = 30;

/** 压缩方法：直接存储 */
const METHOD_STORED = 0;
/** 压缩方法：deflate */
const METHOD_DEFLATED = 8;

/** zip64 哨兵值（出现在 32 位字段里表示"真值在 zip64 extra 中"） */
const ZIP64_SENTINEL = 0xffffffff;

/** 单个条目（只保留解压所需字段） */
export interface ZipEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const ZIP_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** 计算 ZIP 条目 CRC32（供 OOXML 结构校验核对中央目录中的 crc 字段）。 */
export function computeZipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = ZIP_CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 可写入的 ZIP 条目（统一生成器与原生编辑重写共用的最小形状） */
export interface ZipWriteEntry {
  name: string;
  data: Buffer;
}

/**
 * 手写最小 ZIP 打包（deflate 压缩，UTF-8 文件名，固定时间戳）。
 *
 * 与 `nativeOfficeGenerators.buildZip` 原先实现逐字节一致（2026-12-25 归一化到
 * 本模块，供生成器与 OOXML 原生局部编辑重写共用，CS01 单一实现）。
 */
export function buildZipArchive(entries: ZipWriteEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const crc = computeZipCrc32(entry.data);
    const compressed = deflateRawSync(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(central);
  const centralStart = offset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralDir, eocd]);
}

/**
 * 只读 ZIP 视图（一次解析中央目录，按需解压单个条目）。
 */
export class ZipArchive {
  private constructor(
    private readonly buf: Buffer,
    private readonly entries: Map<string, ZipEntry>,
    private readonly rawEntries: ZipEntry[]
  ) {}

  /** 解析 zip（只读中央目录，不解压内容） */
  static open(buf: Buffer): ZipArchive {
    const eocd = findEocdOffset(buf);
    const total = buf.readUInt16LE(eocd + 10);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (cdOffset === ZIP64_SENTINEL) {
      throw new Error('暂不支持 zip64 容器（条目数或体积超出 32 位上限）');
    }

    const entries = new Map<string, ZipEntry>();
    const allEntries: ZipEntry[] = [];
    let cursor = cdOffset;
    for (let i = 0; i < total; i++) {
      const entry = readCentralEntry(buf, cursor);
      entries.set(entry.name, entry);
      allEntries.push(entry);
      cursor +=
        CD_MIN_BYTES +
        entry.nameLength +
        entry.extraLength +
        entry.commentLength;
    }
    return new ZipArchive(buf, entries, allEntries);
  }

  /** 全部条目名（唯一名，按中央目录顺序；与原行为兼容） */
  names(): string[] {
    return [...this.entries.keys()];
  }

  /** 条目元数据快照（唯一名；供上层在解压前做数量/体积门限，避免 zip 炸弹） */
  list(): ZipEntry[] {
    return [...this.entries.values()];
  }

  /** 全部中央目录条目（含重复名，供校验器检查重复成员）。 */
  allEntries(): ZipEntry[] {
    return [...this.rawEntries];
  }

  /** 读取指定条目（按条目对象，保留重复名区分能力）。 */
  readEntry(entry: ZipEntry): Buffer {
    return inflateEntry(this.buf, entry);
  }

  /** 读取并解压条目；不存在 ⇒ 抛错（不返回空 Buffer，避免被当成"空文档"） */
  read(name: string): Buffer {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`zip 内不存在条目：${name}`);
    return inflateEntry(this.buf, entry);
  }

  /** 按 UTF-8 读取条目文本 */
  readText(name: string): string {
    return this.read(name).toString('utf8');
  }
}

interface RawCentralEntry extends ZipEntry {
  nameLength: number;
  extraLength: number;
  commentLength: number;
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < EOCD_MIN_BYTES) {
    throw new Error('不是有效的 zip：文件长度不足 EOCD');
  }
  const last = buf.length - EOCD_MIN_BYTES;
  const first = Math.max(0, buf.length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT);
  // 从尾部向前扫：EOCD 之后只可能跟着注释，因此命中即是最内层的那一个
  for (let offset = last; offset >= first; offset--) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) return offset;
  }
  throw new Error('不是有效的 zip：未找到中央目录结尾（EOCD）');
}

function readCentralEntry(buf: Buffer, offset: number): RawCentralEntry {
  if (buf.readUInt32LE(offset) !== CD_SIG) {
    throw new Error(`zip 中央目录损坏：偏移 ${offset} 处不是条目签名`);
  }
  const method = buf.readUInt16LE(offset + 10);
  const crc32 = buf.readUInt32LE(offset + 16);
  const compressedSize = buf.readUInt32LE(offset + 20);
  const uncompressedSize = buf.readUInt32LE(offset + 24);
  const nameLength = buf.readUInt16LE(offset + 28);
  const extraLength = buf.readUInt16LE(offset + 30);
  const commentLength = buf.readUInt16LE(offset + 32);
  const localHeaderOffset = buf.readUInt32LE(offset + 42);
  const nameStart = offset + CD_MIN_BYTES;
  const name = buf.toString('utf8', nameStart, nameStart + nameLength);

  if (
    compressedSize === ZIP64_SENTINEL ||
    uncompressedSize === ZIP64_SENTINEL ||
    localHeaderOffset === ZIP64_SENTINEL
  ) {
    throw new Error(`暂不支持 zip64 条目：${name}`);
  }

  return {
    name,
    method,
    crc32,
    compressedSize,
    uncompressedSize,
    localHeaderOffset,
    nameLength,
    extraLength,
    commentLength,
  };
}

function inflateEntry(buf: Buffer, entry: ZipEntry): Buffer {
  const lfh = entry.localHeaderOffset;
  if (buf.readUInt32LE(lfh) !== LFH_SIG) {
    throw new Error(`zip 本地文件头损坏：${entry.name}`);
  }
  // 本地头的 name/extra 长度可能与中央目录不同（尤其带 data descriptor 时），
  // 因此必须读本地头自己的长度字段来定位数据起点。
  const nameLength = buf.readUInt16LE(lfh + 26);
  const extraLength = buf.readUInt16LE(lfh + 28);
  const dataStart = lfh + LFH_MIN_BYTES + nameLength + extraLength;
  const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === METHOD_STORED) return Buffer.from(raw);
  if (entry.method === METHOD_DEFLATED) return inflateRawSync(raw);
  throw new Error(
    `不支持的 zip 压缩方法 ${entry.method}（${entry.name}）：仅支持 store/deflate`
  );
}
