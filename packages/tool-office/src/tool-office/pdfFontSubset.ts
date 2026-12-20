/**
 * TrueType（`glyf` 轮廓）最小子集化：仅保留文档实际用到的字形，供 PDFTool 内嵌字体用。
 *
 * 背景（T0-3 / OFF-03）：此前 PDFTool 整份嵌入系统 CJK 字体（如 simhei.ttf 9.7MB，
 * 压缩后约 5MB）。本模块零新依赖地实现单文件 TTF 子集化：
 * - 支持单文件 TrueType（`glyf` / `loca`）与 TTC 集合（`ttcf`，取第 0 个 face）；CFF（`OTTO`）
 *   返回 null，由调用方回退整份嵌入（行为不变）；
 * - 字形重编号（`.notdef` 保留 GID 0），并重写复合字形内的组件 GID；
 * - 输出最小集：head / hhea / maxp / hmtx / loca / glyf / cmap(format 12) / post(v3)，
 *   以及按原样复制的 OS/2、name 与 hinting 表（cvt / fpgm / prep / gasp）。
 */

const SFNT_TRUETYPE = 0x00010000;
const SFNT_TRUE = 0x74727565; // 'true'
const SFNT_TTC = 0x74746366; // 'ttcf'
/** 需要按原样复制的小表（非必需表由渲染器忽略） */
const COPY_TABLES = ['OS/2', 'name', 'cvt ', 'fpgm', 'prep', 'gasp'] as const;

interface FontTable {
  offset: number;
  length: number;
}

export interface TrueTypeSubsetResult {
  /** 子集化后的单文件 TTF 数据 */
  data: Buffer;
  /** CID（从 1 起）→ 子集字体 GID（0 = .notdef） */
  cidToGid: number[];
}

function readTables(buf: Buffer): Map<string, FontTable> | null {
  if (buf.length < 12) return null;
  let dirOffset = 0;
  let version = buf.readUInt32BE(0);
  if (version === SFNT_TTC) {
    if (buf.length < 16) return null;
    const numFonts = buf.readUInt32BE(8);
    if (numFonts < 1 || 12 + 4 > buf.length) return null;
    dirOffset = buf.readUInt32BE(12);
    if (dirOffset + 12 > buf.length) return null;
    version = buf.readUInt32BE(dirOffset);
  }
  if (version !== SFNT_TRUETYPE && version !== SFNT_TRUE) return null;
  const numTables = buf.readUInt16BE(dirOffset + 4);
  if (dirOffset + 12 + numTables * 16 > buf.length) return null;
  const tables = new Map<string, FontTable>();
  for (let i = 0; i < numTables; i++) {
    const p = dirOffset + 12 + i * 16;
    const tag = buf.toString('latin1', p, p + 4);
    const offset = buf.readUInt32BE(p + 8);
    const length = buf.readUInt32BE(p + 12);
    if (offset + length > buf.length) return null;
    tables.set(tag, { offset, length });
  }
  return tables;
}

type CmapLookup = (codePoint: number) => number;

function buildFormat12Lookup(buf: Buffer, offset: number): CmapLookup {
  const numGroups = buf.readUInt32BE(offset + 12);
  const groupsStart = offset + 16;
  return (cp: number): number => {
    let lo = 0;
    let hi = numGroups - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = groupsStart + mid * 12;
      const start = buf.readUInt32BE(p);
      const end = buf.readUInt32BE(p + 4);
      if (cp < start) hi = mid - 1;
      else if (cp > end) lo = mid + 1;
      else return buf.readUInt32BE(p + 8) + (cp - start);
    }
    return 0;
  };
}

function buildFormat4Lookup(buf: Buffer, offset: number): CmapLookup {
  const segCount = buf.readUInt16BE(offset + 6) >> 1;
  const endBase = offset + 14;
  const startBase = endBase + segCount * 2 + 2;
  const deltaBase = startBase + segCount * 2;
  const rangeBase = deltaBase + segCount * 2;
  return (cp: number): number => {
    if (cp > 0xffff) return 0;
    for (let i = 0; i < segCount; i++) {
      const end = buf.readUInt16BE(endBase + i * 2);
      if (cp > end) continue;
      const start = buf.readUInt16BE(startBase + i * 2);
      if (cp < start) return 0;
      const delta = buf.readInt16BE(deltaBase + i * 2);
      const rangeOffset = buf.readUInt16BE(rangeBase + i * 2);
      if (rangeOffset === 0) return (cp + delta) & 0xffff;
      const glyphPos = rangeBase + i * 2 + rangeOffset + (cp - start) * 2;
      if (glyphPos + 2 > buf.length) return 0;
      const gid = buf.readUInt16BE(glyphPos);
      return gid === 0 ? 0 : (gid + delta) & 0xffff;
    }
    return 0;
  };
}

function buildCmapLookup(buf: Buffer, cmap: FontTable): CmapLookup | null {
  const base = cmap.offset;
  const end = base + cmap.length;
  if (cmap.length < 4) return null;
  const count = buf.readUInt16BE(base + 2);
  let best: { offset: number; format: number; rank: number } | null = null;
  for (let i = 0; i < count; i++) {
    const rec = base + 4 + i * 8;
    if (rec + 8 > end) break;
    const platform = buf.readUInt16BE(rec);
    const encoding = buf.readUInt16BE(rec + 2);
    const subOffset = base + buf.readUInt32BE(rec + 4);
    if (subOffset + 16 > buf.length) continue;
    const format = buf.readUInt16BE(subOffset);
    if (format !== 4 && format !== 12) continue;
    let rank = 0;
    if (format === 12) {
      rank = platform === 3 && encoding === 10 ? 4 : 3;
    } else {
      rank = platform === 3 && encoding === 1 ? 2 : platform === 0 ? 1 : 0;
    }
    if (rank === 0) continue;
    if (!best || rank > best.rank) best = { offset: subOffset, format, rank };
  }
  if (!best) return null;
  return best.format === 12
    ? buildFormat12Lookup(buf, best.offset)
    : buildFormat4Lookup(buf, best.offset);
}

function glyphSpan(
  buf: Buffer,
  loca: FontTable,
  glyf: FontTable,
  gid: number,
  longLoca: boolean
): { start: number; end: number } {
  const base = loca.offset;
  const read = (index: number): number =>
    longLoca
      ? buf.readUInt32BE(base + index * 4)
      : buf.readUInt16BE(base + index * 2) * 2;
  const start = read(gid);
  const end = read(gid + 1);
  if (!(end > start) || start < 0 || end > glyf.length) {
    return { start: 0, end: 0 };
  }
  return { start, end };
}

interface ComponentRef {
  /** 组件 GID 字段在字形数据内的偏移 */
  gidOffset: number;
  gid: number;
}

/** 解析复合字形的组件记录，返回各组件 GID 字段位置与旧 GID */
function parseCompositeComponents(glyph: Buffer): ComponentRef[] {
  const refs: ComponentRef[] = [];
  let p = 10;
  while (p + 4 <= glyph.length) {
    const flags = glyph.readUInt16BE(p);
    const gid = glyph.readUInt16BE(p + 2);
    refs.push({ gidOffset: p + 2, gid });
    p += 4;
    p += flags & 0x0001 ? 4 : 2; // ARG_1_AND_2_ARE_WORDS
    if (flags & 0x0008)
      p += 2; // WE_HAVE_A_SCALE
    else if (flags & 0x0040)
      p += 4; // WE_HAVE_AN_X_AND_Y_SCALE
    else if (flags & 0x0080) p += 8; // WE_HAVE_A_TWO_BY_TWO
    if (!(flags & 0x0020)) break; // MORE_COMPONENTS
  }
  return refs;
}

function tableChecksum(data: Buffer): number {
  let sum = 0;
  const len = data.length;
  let i = 0;
  for (; i + 4 <= len; i += 4) {
    sum = (sum + data.readUInt32BE(i)) >>> 0;
  }
  if (i < len) {
    let last = 0;
    for (let k = i; k < len; k++) {
      last |= data[k]! << (24 - (k - i) * 8);
    }
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

/** 构造最小 cmap（单个 format 12 子表：平台 3 / 编码 10，全 Unicode 覆盖） */
function buildSubsetCmap(
  entries: ReadonlyArray<{ cp: number; gid: number }>
): Buffer {
  const groups: Array<{ start: number; end: number; startGlyph: number }> = [];
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (
      last &&
      entry.cp === last.end + 1 &&
      entry.gid === last.startGlyph + (entry.cp - last.start)
    ) {
      last.end = entry.cp;
    } else {
      groups.push({
        start: entry.cp,
        end: entry.cp,
        startGlyph: entry.gid,
      });
    }
  }
  const subSize = 16 + groups.length * 12;
  const cmapBuf = Buffer.alloc(12 + subSize);
  cmapBuf.writeUInt16BE(0, 0); // version
  cmapBuf.writeUInt16BE(1, 2); // numTables
  cmapBuf.writeUInt16BE(3, 4); // platformID
  cmapBuf.writeUInt16BE(10, 6); // encodingID（UCS-4）
  cmapBuf.writeUInt32BE(12, 8); // subtable offset
  // format 12 subtable
  cmapBuf.writeUInt16BE(12, 12);
  cmapBuf.writeUInt16BE(0, 14);
  cmapBuf.writeUInt32BE(subSize, 16);
  cmapBuf.writeUInt32BE(0, 20);
  cmapBuf.writeUInt32BE(groups.length, 24);
  let p = 28;
  for (const g of groups) {
    cmapBuf.writeUInt32BE(g.start, p);
    cmapBuf.writeUInt32BE(g.end, p + 4);
    cmapBuf.writeUInt32BE(g.startGlyph, p + 8);
    p += 12;
  }
  return cmapBuf;
}

/** 组装 sfnt 字体（表目录按 tag 升序；计算表校验和与 head.checkSumAdjustment） */
function assembleSfnt(
  version: number,
  tables: ReadonlyMap<string, Buffer>
): Buffer {
  const tags = Array.from(tables.keys()).sort();
  const numTables = tags.length;
  let searchRange = 1;
  let entrySelector = 0;
  while (searchRange * 2 <= numTables) {
    searchRange *= 2;
    entrySelector++;
  }
  searchRange *= 16;
  const rangeShift = numTables * 16 - searchRange;

  const offsets = new Map<string, number>();
  let offset = 12 + numTables * 16;
  for (const tag of tags) {
    offsets.set(tag, offset);
    const len = tables.get(tag)!.length;
    offset += (len + 3) & ~3;
  }
  const out = Buffer.alloc(offset);
  out.writeUInt32BE(version, 0);
  out.writeUInt16BE(numTables, 4);
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(rangeShift, 10);

  let rec = 12;
  for (const tag of tags) {
    const data = tables.get(tag)!;
    const at = offsets.get(tag)!;
    out.write(tag, rec, 4, 'latin1');
    out.writeUInt32BE(tableChecksum(data), rec + 4);
    out.writeUInt32BE(at, rec + 8);
    out.writeUInt32BE(data.length, rec + 12);
    data.copy(out, at);
    rec += 16;
  }

  const adjustment = (0xb1b0afba - tableChecksum(out)) >>> 0;
  out.writeUInt32BE(adjustment, offsets.get('head')! + 8);
  return out;
}

/**
 * 子集化 TrueType 字体：仅保留 `cidMap` 中码点对应的字形（含复合字形的组件与 `.notdef`）。
 * 支持单文件 TrueType 与 TTC（取第 0 个 face）；不支持的字体形态（CFF / 缺少必需表）返回 null，由调用方回退整份嵌入。
 */
export function subsetTrueTypeFont(
  fontData: Buffer,
  cidMap: ReadonlyMap<number, number>
): TrueTypeSubsetResult | null {
  try {
    const rawTables = readTables(fontData);
    if (!rawTables) return null;
    const headTable = rawTables.get('head');
    const hheaTable = rawTables.get('hhea');
    const maxpTable = rawTables.get('maxp');
    const hmtxTable = rawTables.get('hmtx');
    const locaTable = rawTables.get('loca');
    const glyfTable = rawTables.get('glyf');
    const cmapTable = rawTables.get('cmap');
    if (
      !headTable ||
      !hheaTable ||
      !maxpTable ||
      !hmtxTable ||
      !locaTable ||
      !glyfTable ||
      !cmapTable ||
      headTable.length < 54 ||
      hheaTable.length < 36 ||
      maxpTable.length < 6
    ) {
      return null;
    }
    const maxpVersion = fontData.readUInt32BE(maxpTable.offset);
    if (maxpVersion !== SFNT_TRUETYPE) return null; // 仅 TrueType outlines（非 CFF）
    const lookup = buildCmapLookup(fontData, cmapTable);
    if (!lookup) return null;

    const longLoca = fontData.readInt16BE(headTable.offset + 50) !== 0;
    const numGlyphs = fontData.readUInt16BE(maxpTable.offset + 4);
    const glyphData = (gid: number): Buffer => {
      const span = glyphSpan(fontData, locaTable, glyfTable, gid, longLoca);
      return fontData.subarray(
        glyfTable.offset + span.start,
        glyfTable.offset + span.end
      );
    };

    // 收集所需字形（.notdef + 用到的码点字形 + 复合字形的组件，递归展开）
    const needed = new Set<number>();
    const queue: number[] = [];
    const addGlyph = (gid: number): void => {
      if (gid < 0 || gid >= numGlyphs || needed.has(gid)) return;
      needed.add(gid);
      queue.push(gid);
    };
    addGlyph(0);
    for (const cp of cidMap.keys()) addGlyph(lookup(cp));
    while (queue.length > 0) {
      const gid = queue.pop();
      if (gid === undefined) break;
      const glyph = glyphData(gid);
      if (glyph.length >= 10 && glyph.readInt16BE(0) < 0) {
        for (const comp of parseCompositeComponents(glyph)) addGlyph(comp.gid);
      }
    }

    const oldGids = Array.from(needed).sort((a, b) => a - b);
    const oldToNew = new Map<number, number>();
    oldGids.forEach((gid, index) => oldToNew.set(gid, index));
    const newCount = oldGids.length;

    // glyf / loca（long 格式，每字形 4 字节对齐）
    const glyphChunks: Buffer[] = [];
    const locaOffsets: number[] = [];
    let glyfLength = 0;
    for (const oldGid of oldGids) {
      locaOffsets.push(glyfLength);
      let glyph = Buffer.from(glyphData(oldGid));
      if (glyph.length >= 10 && glyph.readInt16BE(0) < 0) {
        for (const comp of parseCompositeComponents(glyph)) {
          glyph.writeUInt16BE(oldToNew.get(comp.gid) ?? 0, comp.gidOffset);
        }
      }
      const pad = (4 - (glyph.length % 4)) % 4;
      if (pad > 0) glyph = Buffer.concat([glyph, Buffer.alloc(pad)]);
      glyphChunks.push(glyph);
      glyfLength += glyph.length;
    }
    locaOffsets.push(glyfLength);
    const glyf = Buffer.concat(glyphChunks, glyfLength);
    const loca = Buffer.alloc(locaOffsets.length * 4);
    locaOffsets.forEach((value, index) => loca.writeUInt32BE(value, index * 4));

    // hmtx（每个字形都写完整长度量；hhea.numberOfHMetrics = newCount）
    const originalMetrics = fontData.readUInt16BE(hheaTable.offset + 34);
    const hmtx = Buffer.alloc(newCount * 4);
    oldGids.forEach((oldGid, newGid) => {
      let advance = 0;
      let lsb = 0;
      if (originalMetrics > 0) {
        if (oldGid < originalMetrics) {
          advance = fontData.readUInt16BE(hmtxTable.offset + oldGid * 4);
          lsb = fontData.readInt16BE(hmtxTable.offset + oldGid * 4 + 2);
        } else {
          advance = fontData.readUInt16BE(
            hmtxTable.offset + (originalMetrics - 1) * 4
          );
          lsb = fontData.readInt16BE(
            hmtxTable.offset +
              originalMetrics * 4 +
              (oldGid - originalMetrics) * 2
          );
        }
      }
      hmtx.writeUInt16BE(advance, newGid * 4);
      hmtx.writeInt16BE(lsb, newGid * 4 + 2);
    });

    const head = Buffer.from(
      fontData.subarray(headTable.offset, headTable.offset + 54)
    );
    head.writeUInt32BE(0, 8); // checkSumAdjustment 在 assembleSfnt 末尾写入
    head.writeInt16BE(1, 50); // indexToLocFormat = long
    const hhea = Buffer.from(
      fontData.subarray(hheaTable.offset, hheaTable.offset + 36)
    );
    hhea.writeUInt16BE(newCount, 34);
    const maxp = Buffer.from(
      fontData.subarray(maxpTable.offset, maxpTable.offset + maxpTable.length)
    );
    maxp.writeUInt16BE(newCount, 4);

    const cidToGid = new Array<number>(cidMap.size + 1).fill(0);
    const cmapEntries: Array<{ cp: number; gid: number }> = [];
    const sortedCps = Array.from(cidMap.keys()).sort((a, b) => a - b);
    for (const cp of sortedCps) {
      const newGid = oldToNew.get(lookup(cp)) ?? 0;
      const cid = cidMap.get(cp);
      if (cid !== undefined && cid >= 0 && cid < cidToGid.length) {
        cidToGid[cid] = newGid;
      }
      cmapEntries.push({ cp, gid: newGid });
    }

    const post = Buffer.alloc(32);
    post.writeUInt32BE(0x00030000, 0);

    const tables = new Map<string, Buffer>([
      ['cmap', buildSubsetCmap(cmapEntries)],
      ['glyf', glyf],
      ['head', head],
      ['hhea', hhea],
      ['hmtx', hmtx],
      ['loca', loca],
      ['maxp', maxp],
      ['post', post],
    ]);
    for (const tag of COPY_TABLES) {
      const table = rawTables.get(tag);
      if (table) {
        tables.set(
          tag,
          Buffer.from(
            fontData.subarray(table.offset, table.offset + table.length)
          )
        );
      }
    }

    return {
      data: assembleSfnt(SFNT_TRUETYPE, tables),
      cidToGid,
    };
  } catch {
    // @ignore-catch — 字体结构异常（解析越界等）⇒ 回退整份嵌入，不让排版流程整体失败
    return null;
  }
}
