/**
 * #2683：存量超大事件行隔离修复。
 *
 * 将 events.jsonl 中超过单事件上限的行原样外置到 `<file>.oversized-<ts>.jsonl`
 * （并保留完整原始文件备份 `<file>.bak-oversized-<ts>`），有效行原子重写回 events.jsonl；
 * 读取/重写按 64KB 分块流式处理，单行超限后不再在内存中累积整行字符串。
 */
import { promises as fs } from 'node:fs';
import { MAX_EVENT_BYTES } from './eventSizeGuard';

const CHUNK_SIZE = 64 * 1024;

export interface OversizedQuarantineResult {
  changed: boolean;
  removedLines: number;
  removedBytes: number;
  keptLines: number;
  backupPath?: string;
  oversizedPath?: string;
}

export async function quarantineOversizedEventLines(
  filePath: string,
  options: { limitBytes?: number } = {}
): Promise<OversizedQuarantineResult> {
  const limitBytes = options.limitBytes ?? MAX_EVENT_BYTES;
  const result: OversizedQuarantineResult = {
    changed: false,
    removedLines: 0,
    removedBytes: 0,
    keptLines: 0,
  };
  let input: fs.FileHandle | undefined;
  let tempOut: fs.FileHandle | undefined;
  let oversizeOut: fs.FileHandle | undefined;
  try {
    // #2732：新建空会话尚无 events.jsonl 属正常初始态，入口 ENOENT 直接 no-op，不抛异常
    try {
      const preStat = await fs.stat(filePath);
      if (!preStat.isFile() || preStat.size === 0) {
        return result;
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') {
        return result;
      }
      throw statErr;
    }
    input = await fs.open(filePath, 'r');
    const stat = await input.stat();
    if (stat.size === 0) {
      await input.close();
      input = undefined;
      return result;
    }
    const ts = Date.now();
    const tempPath = `${filePath}.quarantine-${ts}.tmp`;
    const oversizedPath = `${filePath}.oversized-${ts}.jsonl`;
    const backupPath = `${filePath}.bak-oversized-${ts}`;
    tempOut = await fs.open(tempPath, 'w');
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let lineOversize = false;
    let totalKeptBytes = 0;
    let skipTrailingEmpty = true;

    const flushLine = async (hadNewline: boolean) => {
      if (lineBytes === 0 && !hadNewline && lineChunks.length === 0) return;
      if (lineOversize) {
        result.changed = true;
        result.removedLines += 1;
        result.removedBytes += lineBytes;
        if (!oversizeOut) {
          oversizeOut = await fs.open(oversizedPath, 'w');
        }
        if (lineChunks.length > 0) {
          await oversizeOut.write(Buffer.concat(lineChunks));
        }
        if (hadNewline) await oversizeOut.write(Buffer.from('\n'));
      } else {
        const lineBuf = Buffer.concat(lineChunks);
        await tempOut!.write(lineBuf);
        if (hadNewline) await tempOut!.write(Buffer.from('\n'));
        else if (lineBuf.length > 0) {
          // 缺尾换行的完整最后一行保持原样（torn-tail 逻辑另行判定）
        }
        totalKeptBytes += lineBuf.length + (hadNewline ? 1 : 0);
        result.keptLines += 1;
      }
      lineChunks = [];
      lineBytes = 0;
      lineOversize = false;
    };

    const buf = Buffer.allocUnsafe(CHUNK_SIZE);
    let position = 0;
    while (position < stat.size) {
      const { bytesRead } = await input.read(
        buf,
        0,
        Math.min(CHUNK_SIZE, stat.size - position),
        position
      );
      if (bytesRead <= 0) break;
      position += bytesRead;
      let offset = 0;
      while (offset < bytesRead) {
        const nl = buf.indexOf(0x0a, offset);
        const end = nl >= 0 && nl < bytesRead ? nl : bytesRead;
        const slice = buf.subarray(offset, end);
        lineBytes += slice.length;
        if (!lineOversize && lineBytes > limitBytes) {
          lineOversize = true;
          // 转存已累积的前缀并清空内存缓冲
          if (!oversizeOut) oversizeOut = await fs.open(oversizedPath, 'w');
          if (lineChunks.length > 0) {
            await oversizeOut.write(Buffer.concat(lineChunks));
            lineChunks = [];
          }
        }
        if (lineOversize) {
          if (slice.length > 0 && oversizeOut) await oversizeOut.write(slice);
        } else if (slice.length > 0) {
          lineChunks.push(Buffer.from(slice));
        }
        if (nl >= 0 && nl < bytesRead) {
          await flushLine(true);
          offset = nl + 1;
        } else {
          offset = bytesRead;
        }
      }
      skipTrailingEmpty = false;
    }
    if (lineBytes > 0 || lineOversize || lineChunks.length > 0) {
      await flushLine(false);
    }
    void skipTrailingEmpty;
    void totalKeptBytes;
    await tempOut.close();
    tempOut = undefined;
    await input.close();
    input = undefined;
    if (oversizeOut) {
      await oversizeOut.close();
      oversizeOut = undefined;
    }
    if (!result.changed) {
      await fs.rm(tempPath, { force: true });
      return result;
    }
    // 保留完整原始备份后原子替换 events.jsonl
    await fs.copyFile(filePath, backupPath);
    await fs.rename(tempPath, filePath);
    result.backupPath = backupPath;
    result.oversizedPath = oversizedPath;
    return result;
  } catch (err) {
    try {
      await input?.close();
    } catch {
      // ignore
    }
    try {
      await tempOut?.close();
    } catch {
      // ignore
    }
    try {
      await oversizeOut?.close();
    } catch {
      // ignore
    }
    throw err;
  }
}
