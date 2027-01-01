/**
 * #2683：存量超大事件行隔离修复。
 *
 * 将 events.jsonl 中超过单事件上限的行原样外置到 `<file>.oversized-<ts>.jsonl`
 * （并保留完整原始文件备份 `<file>.bak-oversized-<ts>`），有效行原子重写回 events.jsonl；
 * 读取/重写按 64KB 分块流式处理，单行超限后不再在内存中累积整行字符串。
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { MAX_EVENT_BYTES } from './eventSizeGuard';

const CHUNK_SIZE = 64 * 1024;
/** 隔离备份/外置原始行的保留期（7 天） */
export const QUARANTINE_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 残留 .quarantine-*.tmp 的保留期（1 小时；正常隔离远小于此时长） */
export const QUARANTINE_TMP_RETENTION_MS = 60 * 60 * 1000;
/**
 * 隔离产物总量预算（#2800）：超过 8MB 的事件行隔离出的备份/外置文件可能是 GB 级；
 * 仅靠 7 天 TTL 会让 160MB 级产物长期滞留。超预算时按 mtime 保留最新并删除最旧
 * （至少保留最新一份，避免刚产出的取证现场被立即删空）。
 */
export const QUARANTINE_ARTIFACT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export interface QuarantineCleanupOptions {
  maxAgeMs?: number;
  tmpMaxAgeMs?: number;
  maxTotalBytes?: number;
  now?: number;
}

export interface QuarantineCleanupResult {
  removedFiles: number;
  freedBytes: number;
}

type QuarantineArtifactKind = 'artifact' | 'tmp';

interface QuarantineCandidate {
  full: string;
  kind: QuarantineArtifactKind;
  mtimeMs: number;
  size: number;
}

function artifactKind(
  name: string,
  baseName: string
): 'artifact' | 'tmp' | null {
  const prefix = `${baseName}.`;
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length);
  if (/^bak-oversized-\d+$/.test(rest)) return 'artifact';
  if (/^oversized-\d+\.jsonl$/.test(rest)) return 'artifact';
  if (/^quarantine-\d+\.tmp$/.test(rest)) return 'tmp';
  return null;
}

async function collectDirArtifacts(
  dir: string,
  baseName: string,
  out: QuarantineCandidate[]
): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const kind = artifactKind(name, baseName);
    if (!kind) continue;
    const full = join(dir, name);
    try {
      const st = await fs.stat(full);
      if (!st.isFile()) continue;
      out.push({ full, kind, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // @ignore-catch — 统计失败跳过该条目，不影响其余清理
    }
  }
}

async function cleanupCandidates(
  candidates: QuarantineCandidate[],
  options: QuarantineCleanupOptions
): Promise<QuarantineCleanupResult> {
  const result: QuarantineCleanupResult = { removedFiles: 0, freedBytes: 0 };
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? QUARANTINE_ARTIFACT_RETENTION_MS;
  const tmpMaxAgeMs = options.tmpMaxAgeMs ?? QUARANTINE_TMP_RETENTION_MS;
  const maxTotalBytes =
    options.maxTotalBytes ?? QUARANTINE_ARTIFACT_MAX_TOTAL_BYTES;
  const remainingArtifacts: QuarantineCandidate[] = [];

  for (const candidate of candidates) {
    const ttl = candidate.kind === 'tmp' ? tmpMaxAgeMs : maxAgeMs;
    if (now - candidate.mtimeMs < ttl) {
      if (candidate.kind === 'artifact') remainingArtifacts.push(candidate);
      continue;
    }
    try {
      await fs.rm(candidate.full, { force: true });
      result.removedFiles += 1;
      result.freedBytes += candidate.size;
    } catch {
      // @ignore-catch — 清理失败不影响主流程，下次继续尝试
    }
  }

  if (maxTotalBytes > 0 && remainingArtifacts.length > 0) {
    remainingArtifacts.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full)
    );
    let keptBytes = 0;
    for (let i = 0; i < remainingArtifacts.length; i++) {
      const item = remainingArtifacts[i];
      // 至少保留最新一份：即便单份就超过预算，也留给取证窗口由 TTL 兜底。
      const withinBudget =
        keptBytes + item.size <= maxTotalBytes || i === 0;
      if (withinBudget) {
        keptBytes += item.size;
        continue;
      }
      try {
        await fs.rm(item.full, { force: true });
        result.removedFiles += 1;
        result.freedBytes += item.size;
      } catch {
        // @ignore-catch — 超预算清理失败跳过该条目，下次继续尝试
      }
    }
  }
  return result;
}

/** 清理单个 events.jsonl 对应的过期/超预算隔离产物 */
export async function cleanupQuarantinedEventArtifactsForFile(
  filePath: string,
  options: QuarantineCleanupOptions = {}
): Promise<QuarantineCleanupResult> {
  const candidates: QuarantineCandidate[] = [];
  await collectDirArtifacts(dirname(filePath), basename(filePath), candidates);
  return cleanupCandidates(candidates, options);
}

/** 扫描 sessions 根目录，清理所有会话的过期/超预算隔离产物（启动/维护用） */
export async function cleanupQuarantinedEventArtifactsInSessionsRoot(
  sessionsRoot: string,
  options: QuarantineCleanupOptions = {}
): Promise<QuarantineCleanupResult> {
  const candidates: QuarantineCandidate[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    await collectDirArtifacts(dir, 'events.jsonl', candidates);
    if (depth >= 4) return;
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      await walk(join(dir, entry.name), depth + 1);
    }
  };
  await walk(sessionsRoot, 0);
  return cleanupCandidates(candidates, options);
}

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
  let tempPath: string | undefined;
  let oversizedPath: string | undefined;
  let backupPath: string | undefined;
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
    tempPath = `${filePath}.quarantine-${ts}.tmp`;
    oversizedPath = `${filePath}.oversized-${ts}.jsonl`;
    backupPath = `${filePath}.bak-oversized-${ts}`;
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
          oversizeOut = await fs.open(oversizedPath!, 'w');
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
          if (!oversizeOut) oversizeOut = await fs.open(oversizedPath!, 'w');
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
    // 失败路径不遗留 .tmp / 未提交的隔离产物/备份
    if (tempPath) await fs.rm(tempPath, { force: true }).catch(() => {});
    if (oversizedPath) {
      await fs.rm(oversizedPath, { force: true }).catch(() => {});
    }
    if (backupPath) await fs.rm(backupPath, { force: true }).catch(() => {});
    throw err;
  }
}
