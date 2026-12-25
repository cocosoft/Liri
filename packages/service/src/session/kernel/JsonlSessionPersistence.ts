/**
 * 阶段 P2（2026-12-22）：新内核 JSONL append-only 会话持久化第一切片。
 *
 * 设计要点（对齐方案 §5 目标架构）：
 * - 目录布局：`<root>/s_<encodeURIComponent(sessionId)>/{format.json,events.jsonl,.writer.lock}`；
 * - 单写者：进程内活跃集合 + 跨进程 `wx` 锁文件（pid 存活时可识别陈旧锁）；
 * - 写句柄打开时只截断**物理尾**的半行（torn-tail），中部坏行/未知事件 fail-closed；
 * - 读句柄只读不改盘，尾部半行忽略；未知事件/未来格式抛 `SessionFormatUnsupportedError`；
 * - append 串行赋 seq；`flush()` 调 fsync 作为持久化屏障；close 后写返回 SESSION_READ_ONLY。
 */
import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";
import path from "path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "string_decoder";
import { getLogger } from "@openliri/infra/monitoring";
import {
  KNOWN_SESSION_EVENT_TYPES,
  eventFormatVersionRefusal,
} from "../types/knownEventTypes";
import type { LiriEvent, LiriEventType } from "../types/events";
import {
  SESSION_FORMAT_GENERATION,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionNotFoundError,
  type SessionAppendResult,
  type SessionEventInput,
  type SessionHandle,
  type SessionPersistencePort,
  type SessionReader,
  type SessionSummaryView,
} from "../contracts/sessionPersistenceContract";
import { verifyFormatManifest } from "./SessionFormatManifest";
import { migrationSourceSignature } from "./SessionMigrationSource";
import { parseEventLine, toEventLine } from "./SessionEventLine";
import { SESSION_FORMAT_ERROR_KIND } from "../contracts/sessionPersistenceContract";
import { readCompressedLogIndex } from "./SessionCompressedLogIndex";
import { SESSION_FORMAT_V2_MIGRATIONS } from "./SessionFormatV2Migration";
import {
  compileSessionFormatChain,
  type SessionFormatChain,
  type SessionFormatMigration,
} from "./SessionFormatChain";
import { KERNEL_METRIC, kernelMetrics } from "./SessionKernelMetrics";
import { syncDirectoryBestEffort } from "./DurableDirectory";
import {
  MAINTENANCE_JOURNAL_KIND,
  MAINTENANCE_JOURNAL_PHASE,
  clearMaintenanceJournal,
  deleteMaintenanceJournalPath,
  writeMaintenanceJournal,
} from "./SessionMaintenanceJournal";

const logger = getLogger("session:kernel:jsonl");

const KERNEL_FORMAT_FILE = "format.json";
const KERNEL_WRITER_LOCK_FILE = ".writer.lock";

export interface JsonlSessionPersistenceOptions {
  /** 当前写入/逻辑格式代际（默认 SESSION_FORMAT_GENERATION；测试可注入未来代） */
  currentGeneration?: number;
  /** 相邻代迁移声明（currentGeneration 之前必须完整覆盖） */
  migrations?: readonly SessionFormatMigration[];
  /** 可选 fs 适配器（默认 node:fs/promises；测试/故障注入可替换） */
  fs?: typeof fs;
}

async function syncDirectory(dir: string, fsImpl: typeof fs): Promise<void> {
  await syncDirectoryBestEffort(dir, {
    fsImpl,
    label: "kernel",
    logDebug: (message, meta) => logger.debug(message, meta),
  });
}

async function writeFileDurable(
  fsImpl: typeof fs,
  finalPath: string,
  data: string,
  dir: string,
): Promise<void> {
  const tmpPath = `${finalPath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fsImpl.open>> | null = null;
  try {
    handle = await fsImpl.open(tmpPath, "w");
    await handle.writeFile(data, "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fsImpl.rename(tmpPath, finalPath);
    await syncDirectory(dir, fsImpl);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误，已记录 debug
        logger.debug("kernel: 关闭耐久写入临时句柄失败", {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fsImpl.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始写入错误，已记录 debug
      logger.debug("kernel: 清理耐久写入临时文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

/** 代际文件名：v1 保持历史 `events.jsonl`，v2+ 使用 `events.vN.jsonl`（旧代文件不可变） */
export function eventsFileNameForGeneration(generation: number): string {
  return generation === 1 ? "events.jsonl" : `events.v${generation}.jsonl`;
}

async function resolveEventsReadPath(
  fsImpl: typeof fs,
  dir: string,
  generation: number,
): Promise<{ path: string; compressed: boolean }> {
  const plain = path.join(dir, eventsFileNameForGeneration(generation));
  try {
    await fsImpl.access(plain);
    return { path: plain, compressed: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const gz = `${plain}.gz`;
  try {
    await fsImpl.access(gz);
    return { path: gz, compressed: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return { path: plain, compressed: false };
}

async function readMaybeCompressedBuffer(
  fsImpl: typeof fs,
  filePath: string,
): Promise<Buffer> {
  const plain = await fsImpl.readFile(filePath).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  });
  if (plain !== null) return plain;
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(`${filePath}.gz`).pipe(
    createGunzip(),
  )) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** 进程内同会话写句柄占用表（跨句柄同进程也不能双写） */
const activeWriters = new Set<string>();

interface WriterLockPayload {
  pid: number;
  startedAt: number;
  /** 当前进程启动时间，用于识别同 pid 复用的崩溃残留锁 */
  processStartedAt: number;
  /** 每次加锁唯一令牌，释放/写入前校验所有权，避免误删他人新锁或双写 */
  nonce: string;
  /** 单调租约代次（fencing）：新锁接管旧锁时递增 */
  leaseEpoch: number;
}

const KERNEL_COORDINATION_LOCK_DIR = ".writer-coordination";
const COORDINATION_WAIT_TIMEOUT_MS = 30_000;

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

interface CoordinationOwner {
  pid: number;
  processStartedAt: number;
  nonce: string;
}

async function withCoordinationLock<T>(
  dir: string,
  fsImpl: typeof fs,
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = path.join(dir, KERNEL_COORDINATION_LOCK_DIR);
  const ownerPath = path.join(lockDir, "owner.json");
  const owner: CoordinationOwner = {
    pid: process.pid,
    processStartedAt: currentProcessStartedAt(),
    nonce: randomUUID(),
  };
  const ownerRaw = JSON.stringify(owner);
  const deadline = Date.now() + COORDINATION_WAIT_TIMEOUT_MS;
  for (;;) {
    try {
      await fsImpl.mkdir(lockDir);
      await fsImpl.writeFile(ownerPath, ownerRaw, "utf-8");
      break;
    } catch (err) {
      // @ignore-catch — 协调锁获取失败：非 EEXIST 显式重抛，EEXIST 进入等待/回收
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        const raw = await fsImpl.readFile(ownerPath, "utf-8");
        try {
          const parsed = JSON.parse(raw) as Partial<WriterLockPayload>;
          stale = !isLockPayloadAlive(parsed);
        } catch {
          // @ignore-catch — 协调锁 owner 损坏时按仍被占有处理
          stale = false;
        }
      } catch (readErr) {
        // @ignore-catch — 协调锁 owner 暂不可读时继续等待/过期回收
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          try {
            const st = await fsImpl.stat(lockDir);
            stale = Date.now() - st.mtimeMs > COORDINATION_WAIT_TIMEOUT_MS;
          } catch {
            // @ignore-catch — stat 失败按仍被占有处理
            stale = false;
          }
        }
      }
      if (stale) {
        const stalePath = `${lockDir}.stale.${randomUUID()}`;
        try {
          await fsImpl.rename(lockDir, stalePath);
          await fsImpl.rm(stalePath, { recursive: true, force: true });
          continue;
        } catch (renameErr) {
          // @ignore-catch — 回收竞争失败继续等待，已记录 debug
          logger.debug("kernel: 回收陈旧协调锁失败，继续等待", {
            dir,
            error:
              renameErr instanceof Error
                ? renameErr.message
                : String(renameErr),
          });
        }
      }
      if (Date.now() > deadline) {
        throw new SessionAlreadyOwnedError(path.basename(dir));
      }
      await sleepMs(20);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const current = await fsImpl.readFile(ownerPath, "utf-8");
      if (current === ownerRaw) {
        await fsImpl.rm(lockDir, { recursive: true, force: true });
      }
    } catch (err) {
      // @ignore-catch — 协调锁释放失败不掩盖业务结果，已记录 warn
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("kernel: 释放协调锁失败", {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

const LOCK_PROCESS_START_TOLERANCE_MS = 2000;

function currentProcessStartedAt(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * 判定锁记录是否仍由存活写者持有（fail-closed：信息不完整按仍持有处理）。
 */
function isLockPayloadAlive(info: Partial<WriterLockPayload>): boolean {
  if (
    typeof info.pid !== "number" ||
    !Number.isInteger(info.pid) ||
    info.pid <= 0
  ) {
    return true;
  }
  if (!isProcessAlive(info.pid)) return false;
  if (info.pid === process.pid) {
    if (
      typeof info.processStartedAt === "number" &&
      Number.isFinite(info.processStartedAt)
    ) {
      return (
        Math.abs(info.processStartedAt - currentProcessStartedAt()) <=
        LOCK_PROCESS_START_TOLERANCE_MS
      );
    }
    // 同 pid 且本进程 activeWriters 未登记（openForWrite 已先检查）⇒ 旧进程残留
    return false;
  }
  // 其他存活进程的启动时间不可跨平台可靠查询，保守视为仍持有
  return true;
}

function sessionDirName(sessionId: string): string {
  // encodeURIComponent 不能处理 "." / ".."；额外加固定前缀避免目录名撞保留名/隐藏文件
  if (!sessionId || sessionId === "." || sessionId === "..") {
    throw new SessionFormatUnsupportedError(`invalid sessionId: ${sessionId}`);
  }
  return `s_${encodeURIComponent(sessionId)}`;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    logger.debug("kernel: 进程存活探测失败（按信号权限/不存在分类）", {
      pid,
      code,
    });
    // EPERM = 进程存在但无权限发信号；ESRCH = 不存在
    return code === "EPERM";
  }
}

interface ParsedLog {
  events: LiriEvent[];
  lastSeq: number;
  /** 有效完整行的字节长度（物理尾半行起点） */
  validBytes: number;
  hadTornTail: boolean;
}

function parseLogBuffer(buffer: Buffer, sessionId: string): ParsedLog {
  const events: LiriEvent[] = [];
  let lastSeq = 0;
  let offset = 0;
  let validBytes = 0;
  let hadTornTail = false;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline === -1) {
      hadTornTail = true;
      break;
    }
    const line = buffer.subarray(offset, newline).toString("utf-8").trim();
    offset = newline + 1;
    validBytes = offset;
    if (!line) continue;
    const event = parseEventLine(line, sessionId);
    if (event.seq !== lastSeq + 1) {
      throw new SessionFormatUnsupportedError(
        `non-contiguous event seq: expected ${lastSeq + 1}, got ${event.seq}`,
        SESSION_FORMAT_ERROR_KIND.seqGap,
      );
    }
    lastSeq = event.seq;
    events.push(event);
  }
  return { events, lastSeq, validBytes, hadTornTail };
}

interface StreamScanResult {
  lastSeq: number;
  eventCount: number;
  validBytes: number;
  totalBytes: number;
  hadTornTail: boolean;
}

const STREAM_MAX_LINE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

async function* readHandleChunks(
  fsImpl: typeof fs,
  filePath: string,
): AsyncIterable<Buffer> {
  const handle = await fsImpl.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(STREAM_CHUNK_BYTES);
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        position,
      );
      if (bytesRead <= 0) break;
      position += bytesRead;
      yield Buffer.from(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

async function* readCompressedChunks(gzPath: string): AsyncIterable<Buffer> {
  for await (const chunk of createReadStream(gzPath).pipe(createGunzip())) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

async function scanEventChunks(
  chunks: AsyncIterable<Buffer>,
  sessionId: string,
): Promise<StreamScanResult> {
  let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let absoluteBase = 0;
  let lastSeq = 0;
  let eventCount = 0;
  let validBytes = 0;
  let totalBytes = 0;
  for await (const chunk of chunks) {
    const chunkStart = absoluteBase;
    absoluteBase += chunk.length;
    totalBytes += chunk.length;
    const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    const carryOffset = chunkStart - carry.length;
    let start = 0;
    let newline = data.indexOf(0x0a, start);
    while (newline !== -1) {
      const lineBuf = data.subarray(start, newline);
      if (lineBuf.length > STREAM_MAX_LINE_BYTES) {
        throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
      }
      const line = lineBuf.toString("utf-8").trim();
      if (line) {
        const event = parseEventLine(line, sessionId);
        if (event.seq !== lastSeq + 1) {
          throw new SessionFormatUnsupportedError(
            `non-contiguous event seq: expected ${lastSeq + 1}, got ${event.seq}`,
            SESSION_FORMAT_ERROR_KIND.seqGap,
          );
        }
        lastSeq = event.seq;
        eventCount += 1;
      }
      validBytes = carryOffset + newline + 1;
      start = newline + 1;
      newline = data.indexOf(0x0a, start);
    }
    carry = data.subarray(start);
    if (carry.length > STREAM_MAX_LINE_BYTES) {
      throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
    }
  }
  return {
    lastSeq,
    eventCount,
    validBytes,
    totalBytes,
    hadTornTail: carry.length > 0,
  };
}

async function filesContentEqual(
  fsImpl: typeof fs,
  pathA: string,
  pathB: string,
): Promise<boolean> {
  const statA = await fsImpl.stat(pathA);
  const statB = await fsImpl.stat(pathB);
  if (statA.size !== statB.size) return false;
  const handleA = await fsImpl.open(pathA, "r");
  const handleB = await fsImpl.open(pathB, "r");
  try {
    const bufA = Buffer.alloc(STREAM_CHUNK_BYTES);
    const bufB = Buffer.alloc(STREAM_CHUNK_BYTES);
    let position = 0;
    while (true) {
      const readA = await handleA.read(bufA, 0, bufA.length, position);
      const readB = await handleB.read(bufB, 0, bufB.length, position);
      if (readA.bytesRead !== readB.bytesRead) return false;
      if (readA.bytesRead === 0) return true;
      if (
        Buffer.compare(
          bufA.subarray(0, readA.bytesRead),
          bufB.subarray(0, readB.bytesRead),
        ) !== 0
      ) {
        return false;
      }
      position += readA.bytesRead;
    }
  } finally {
    await handleA.close();
    await handleB.close();
  }
}

async function scanEventsPathStreaming(
  fsImpl: typeof fs,
  filePath: string,
  sessionId: string,
): Promise<StreamScanResult | null> {
  try {
    await fsImpl.access(filePath);
    return await scanEventChunks(readHandleChunks(fsImpl, filePath), sessionId);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const gzPath = `${filePath}.gz`;
  try {
    await fsImpl.access(gzPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return scanEventChunks(readCompressedChunks(gzPath), sessionId);
}

async function readFormatGeneration(
  dir: string,
  currentGeneration: number,
): Promise<number> {
  const formatPath = path.join(dir, KERNEL_FORMAT_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(formatPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SessionFormatUnsupportedError(
        "missing format.json",
        SESSION_FORMAT_ERROR_KIND.missingFormat,
      );
    }
    throw err;
  }
  let parsed: { generation?: unknown };
  try {
    parsed = JSON.parse(raw) as { generation?: unknown };
  } catch {
    throw new SessionFormatUnsupportedError(
      "invalid format.json",
      SESSION_FORMAT_ERROR_KIND.invalidFormat,
    );
  }
  if (
    typeof parsed.generation !== "number" ||
    !Number.isInteger(parsed.generation) ||
    parsed.generation < 1
  ) {
    throw new SessionFormatUnsupportedError(
      `format.json missing/invalid generation: ${String(parsed.generation)}`,
      SESSION_FORMAT_ERROR_KIND.invalidFormat,
    );
  }
  if (parsed.generation > currentGeneration) {
    throw new SessionFormatUnsupportedError(
      `future format generation: ${parsed.generation}`,
      SESSION_FORMAT_ERROR_KIND.futureFormat,
    );
  }
  return parsed.generation;
}

interface LockHandle {
  lockPath: string;
  /** 当前句柄仍持有该锁（token 未被替换） */
  verify: () => Promise<boolean>;
  release: () => Promise<void>;
}

async function acquireWriterLock(
  dir: string,
  fsImpl: typeof fs,
): Promise<LockHandle> {
  return withCoordinationLock(dir, fsImpl, async () => {
    const lockPath = path.join(dir, KERNEL_WRITER_LOCK_FILE);
    let previousEpoch = 0;
    try {
      const previousRaw = await fsImpl.readFile(lockPath, "utf-8");
      const previous = JSON.parse(previousRaw) as Partial<WriterLockPayload>;
      if (
        typeof previous.leaseEpoch === "number" &&
        Number.isFinite(previous.leaseEpoch)
      ) {
        previousEpoch = previous.leaseEpoch;
      }
    } catch {
      // @ignore-catch — 锁不存在或损坏：损坏锁会在下方按仍被占有 fail-closed
    }
    const payload: WriterLockPayload = {
      pid: process.pid,
      startedAt: Date.now(),
      processStartedAt: currentProcessStartedAt(),
      nonce: randomUUID(),
      leaseEpoch: Math.max(Date.now(), previousEpoch + 1),
    };
    const payloadRaw = JSON.stringify(payload);
    const tryCreate = async (): Promise<boolean> => {
      try {
        const fh = await fsImpl.open(lockPath, "wx");
        try {
          await fh.writeFile(payloadRaw, "utf-8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        return true;
      } catch (err) {
        // @ignore-catch — EEXIST 视为已有锁，其它错误显式重抛
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
    };
    let created = await tryCreate();
    if (!created) {
      // 协调锁内只有一个锁操作者：仅当锁记录确认属于已死亡/旧代次写者时才回收
      let staleRaw: string | null = null;
      try {
        const raw = await fsImpl.readFile(lockPath, "utf-8");
        const info = JSON.parse(raw) as Partial<WriterLockPayload>;
        if (!isLockPayloadAlive(info)) staleRaw = raw;
      } catch (err) {
        logger.warn("kernel: 锁文件内容无法解析，按仍被占有处理", {
          lockPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (staleRaw !== null) {
        try {
          const currentRaw = await fsImpl.readFile(lockPath, "utf-8");
          if (currentRaw === staleRaw) {
            await fsImpl.unlink(lockPath);
            created = await tryCreate();
          }
        } catch (err) {
          // @ignore-catch — 陈旧写锁清理失败不吞原始持有事实，已记录 warn
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            logger.warn("kernel: 清理陈旧写锁失败", {
              lockPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
    if (!created) {
      kernelMetrics.inc(KERNEL_METRIC.leaseConflict);
      throw new SessionAlreadyOwnedError(path.basename(dir));
    }
    return {
      lockPath,
      verify: async () => {
        try {
          return (await fsImpl.readFile(lockPath, "utf-8")) === payloadRaw;
        } catch (err) {
          // @ignore-catch — 锁文件消失按所有权丢失返回 false，其它错误显式重抛
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw err;
        }
      },
      release: async () => {
        try {
          await withCoordinationLock(dir, fsImpl, async () => {
            try {
              const raw = await fsImpl.readFile(lockPath, "utf-8");
              if (raw !== payloadRaw) {
                logger.warn("kernel: 写锁已被其他写者替换，跳过释放", {
                  lockPath,
                });
                return;
              }
              await fsImpl.unlink(lockPath);
            } catch (err) {
              // @ignore-catch — 释放失败不掩盖调用方结果，已记录 warn
              if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
              logger.warn("kernel: 释放写锁失败", {
                lockPath,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
        } catch (err) {
          // @ignore-catch — 会话目录可能已被持有租约的维护删除（delete），释放安全跳过
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
          throw err;
        }
      },
    };
  });
}

class JsonlSessionWriter implements SessionHandle {
  private closed = false;
  private nextSeq: number;
  private writeChain: Promise<void> = Promise.resolve();
  private lock: LockHandle | null = null;
  private fileHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
  /** 写失败/耐久失败后锁存：后续 append 拒绝，需 close 后重新打开校验日志 */
  private writeFailure: Error | null = null;
  private poisonCode: "SESSION_WRITE_FAILED" | "SESSION_OWNERSHIP_LOST" =
    "SESSION_WRITE_FAILED";

  private markOwnershipLost(): void {
    if (this.writeFailure && this.poisonCode === "SESSION_OWNERSHIP_LOST") {
      return;
    }
    const failure = new Error(`session ownership lost: ${this.sessionId}`);
    this.writeFailure = failure;
    this.poisonCode = "SESSION_OWNERSHIP_LOST";
    kernelMetrics.inc(KERNEL_METRIC.writerPoisoned);
    kernelMetrics.inc(KERNEL_METRIC.ownershipLost);
    logger.warn("kernel: 写锁已被替换，写句柄 fencing 失败并 poison", {
      sessionId: this.sessionId,
    });
  }

  private async verifyOwnership(): Promise<boolean> {
    if (!this.lock) return false;
    try {
      return await this.lock.verify();
    } catch (err) {
      // @ignore-catch — 校验失败按所有权丢失处理，已记录 warn
      logger.warn("kernel: 校验写锁所有权失败", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  constructor(
    readonly sessionId: string,
    readonly generation: number,
    private readonly dir: string,
    private readonly eventsPath: string,
    private readonly onRelease: () => void,
    private readonly chain: SessionFormatChain,
    private readonly currentGeneration: number,
    private readonly fsImpl: typeof fs,
  ) {
    this.nextSeq = 1;
  }

  private async writeCurrentFormat(): Promise<void> {
    const formatPath = path.join(this.dir, KERNEL_FORMAT_FILE);
    await writeFileDurable(
      this.fsImpl,
      formatPath,
      JSON.stringify({ generation: this.currentGeneration }),
      this.dir,
    );
  }

  /**
   * 写打开旧代日志：只读旧代文件 → 按相邻链迁移 → 先发布新代事件文件（独占命名），
   * 最后才原子切换 format.json；旧代文件保持不可变，崩溃在任一阶段不会破坏旧代。
   */
  private async openMigrationSourceChunks(
    fromGeneration: number,
  ): Promise<AsyncIterable<Buffer> | null> {
    const oldEventsPath = path.join(
      this.dir,
      eventsFileNameForGeneration(fromGeneration),
    );
    try {
      await this.fsImpl.access(oldEventsPath);
      return readHandleChunks(this.fsImpl, oldEventsPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const gzPath = `${oldEventsPath}.gz`;
    try {
      await this.fsImpl.access(gzPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    return readCompressedChunks(gzPath);
  }

  private async migrateFromGeneration(fromGeneration: number): Promise<void> {
    if (fromGeneration === this.currentGeneration) return;
    const plan = this.chain.plan(fromGeneration);
    const oldEventsPath = path.join(
      this.dir,
      eventsFileNameForGeneration(fromGeneration),
    );
    const sourceBefore = await migrationSourceSignature(
      this.fsImpl,
      oldEventsPath,
    );
    const sourceChunks = await this.openMigrationSourceChunks(fromGeneration);
    const tmpPath = `${this.eventsPath}.migrate.${randomUUID()}.tmp`;
    let outHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
    let eventCount = 0;
    let lastSeq = 0;
    let validBytes = 0;
    let totalBytes = 0;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let publishedNewTarget = false;
    try {
      outHandle = await this.fsImpl.open(tmpPath, "w");
      if (sourceChunks) {
        let absoluteBase = 0;
        for await (const chunk of sourceChunks) {
          const chunkStart = absoluteBase;
          absoluteBase += chunk.length;
          totalBytes += chunk.length;
          const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
          const carryOffset = chunkStart - carry.length;
          let start = 0;
          let newline = data.indexOf(0x0a, start);
          while (newline !== -1) {
            const lineBuf = data.subarray(start, newline);
            if (lineBuf.length > STREAM_MAX_LINE_BYTES) {
              throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
            }
            const line = lineBuf.toString("utf-8").trim();
            if (line) {
              const event = parseEventLine(line, this.sessionId);
              if (event.seq !== lastSeq + 1) {
                throw new SessionFormatUnsupportedError(
                  `non-contiguous event seq: expected ${lastSeq + 1}, got ${event.seq}`,
                  SESSION_FORMAT_ERROR_KIND.seqGap,
                );
              }
              let migrated: LiriEvent = event;
              for (const migration of plan) {
                const next = migration.migrateEvent(migrated);
                if (!next || typeof next !== "object") {
                  throw new SessionFormatUnsupportedError(
                    `${migration.name} returned invalid event at seq ${event.seq}`,
                    SESSION_FORMAT_ERROR_KIND.migrationConfig,
                  );
                }
                if (
                  next.seq !== event.seq ||
                  next.sessionId !== event.sessionId
                ) {
                  throw new SessionFormatUnsupportedError(
                    `${migration.name} changed event identity at seq ${event.seq}`,
                    SESSION_FORMAT_ERROR_KIND.migrationConfig,
                  );
                }
                migrated = next;
              }
              const outLine = toEventLine(migrated);
              parseEventLine(outLine, this.sessionId);
              await outHandle.write(outLine, undefined, "utf-8");
              eventCount += 1;
              lastSeq = event.seq;
            }
            validBytes = carryOffset + newline + 1;
            start = newline + 1;
            newline = data.indexOf(0x0a, start);
          }
          carry = data.subarray(start);
          if (carry.length > STREAM_MAX_LINE_BYTES) {
            throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
          }
        }
      }
      if (carry.length > 0) {
        logger.warn("kernel: 旧代日志存在物理尾半行，迁移时丢弃尾部半行", {
          sessionId: this.sessionId,
          fromGeneration,
          validBytes,
          totalBytes,
        });
      }
      await outHandle.sync();
      await outHandle.close();
      outHandle = null;
      const sourceAfter = await migrationSourceSignature(
        this.fsImpl,
        oldEventsPath,
      );
      if (sourceAfter !== sourceBefore) {
        throw new SessionFormatUnsupportedError(
          `migration source changed during migration: v${fromGeneration}`,
          SESSION_FORMAT_ERROR_KIND.sourceDrift,
        );
      }
      let targetExists = false;
      try {
        await this.fsImpl.access(this.eventsPath);
        targetExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (targetExists) {
        if (!(await filesContentEqual(this.fsImpl, this.eventsPath, tmpPath))) {
          throw new SessionFormatUnsupportedError(
            `migration target already exists with different content: v${this.currentGeneration}`,
            SESSION_FORMAT_ERROR_KIND.targetConflict,
          );
        }
        await this.fsImpl.rm(tmpPath, { force: true });
      } else {
        await this.fsImpl.rename(tmpPath, this.eventsPath);
        await syncDirectory(this.dir, this.fsImpl);
        publishedNewTarget = true;
      }
      try {
        await this.writeCurrentFormat();
      } catch (err) {
        if (publishedNewTarget) {
          // 2026-12-25：format.json 切换失败 ⇒ 回收刚发布的新代文件，保持旧代与旧 format 一致
          await this.fsImpl
            .rm(this.eventsPath, { force: true })
            .catch(() => undefined);
          await syncDirectory(this.dir, this.fsImpl).catch(() => undefined);
          logger.warn("kernel: format.json 切换失败，已回收新代文件", {
            sessionId: this.sessionId,
            fromGeneration,
            toGeneration: this.currentGeneration,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }
      logger.info("kernel: 会话日志格式已迁移并发布新代", {
        sessionId: this.sessionId,
        fromGeneration,
        toGeneration: this.currentGeneration,
        events: eventCount,
      });
    } catch (err) {
      if (outHandle) {
        await outHandle.close().catch(() => undefined);
      }
      await this.fsImpl.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async init(): Promise<void> {
    await this.fsImpl.mkdir(this.dir, { recursive: true });
    this.lock = await acquireWriterLock(this.dir, this.fsImpl);
    try {
      const formatPath = path.join(this.dir, KERNEL_FORMAT_FILE);
      let storedGeneration: number | null = null;
      try {
        storedGeneration = await readFormatGeneration(
          this.dir,
          this.currentGeneration,
        );
      } catch (err) {
        if (!(
          err instanceof SessionFormatUnsupportedError &&
          err.reason === "missing format.json"
        )) {
          throw err;
        }
      }
      if (storedGeneration === null) {
        await this.writeCurrentFormat();
        storedGeneration = this.currentGeneration;
      }
      if (storedGeneration < this.currentGeneration) {
        this.chain.plan(storedGeneration);
        await this.migrateFromGeneration(storedGeneration);
      } else if (storedGeneration > this.currentGeneration) {
        throw new SessionFormatUnsupportedError(
          `future format generation: ${storedGeneration}`,
          SESSION_FORMAT_ERROR_KIND.futureFormat,
        );
      }

      // 持有写租约：清理崩溃遗留的解压临时文件（仅当前事件文件前缀）
      try {
        const entries = await this.fsImpl.readdir(this.dir);
        for (const name of entries) {
          if (
            name.startsWith(`${path.basename(this.eventsPath)}.decompress.`) &&
            name.endsWith(".tmp")
          ) {
            try {
              await this.fsImpl.rm(path.join(this.dir, name), { force: true });
              kernelMetrics.inc(KERNEL_METRIC.staleTempCleaned);
            } catch (rmErr) {
              // @ignore-catch — 单个陈旧解压临时文件清理失败不阻断写打开
              logger.debug("kernel: 清理陈旧解压临时文件失败", {
                sessionId: this.sessionId,
                name,
                error: rmErr instanceof Error ? rmErr.message : String(rmErr),
              });
            }
          }
        }
      } catch (err) {
        // @ignore-catch — 目录枚举失败不阻断写打开，保留后续解压/校验主流程
        logger.debug("kernel: 枚举解压临时文件失败", {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // 冷压缩会话在首次追加前按需流式解压回正式 events 文件（持有写租约）
      try {
        await this.fsImpl.access(this.eventsPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          const gzPath = `${this.eventsPath}.gz`;
          try {
            await this.fsImpl.access(gzPath);
            const tmpPlain = `${this.eventsPath}.decompress.${randomUUID()}.tmp`;
            await pipeline(
              createReadStream(gzPath),
              createGunzip(),
              createWriteStream(tmpPlain),
            );
            const h = await this.fsImpl.open(tmpPlain, "r+");
            try {
              await h.sync();
            } finally {
              await h.close();
            }
            await this.fsImpl.rename(tmpPlain, this.eventsPath);
            await this.fsImpl.rm(gzPath, { force: true });
            await this.fsImpl.rm(`${gzPath}.index.json`, { force: true });
            await syncDirectory(this.dir, this.fsImpl);
          } catch (decompressErr) {
            if ((decompressErr as NodeJS.ErrnoException).code !== "ENOENT") {
              throw decompressErr;
            }
          }
        } else {
          throw err;
        }
      }
      let parsed = await scanEventsPathStreaming(
        this.fsImpl,
        this.eventsPath,
        this.sessionId,
      );
      const logExisted = parsed !== null;
      if (parsed === null) {
        parsed = {
          lastSeq: 0,
          eventCount: 0,
          validBytes: 0,
          totalBytes: 0,
          hadTornTail: false,
        };
      }
      this.nextSeq = parsed.lastSeq + 1;
      if (parsed.hadTornTail) {
        // 只截断物理尾半行；中部损坏已由流式解析抛错 fail-closed
        await this.fsImpl.truncate(this.eventsPath, parsed.validBytes);
        kernelMetrics.inc(KERNEL_METRIC.tornTailTruncated);
        logger.warn("kernel: 已截断物理尾半行（torn-tail）", {
          sessionId: this.sessionId,
          validBytes: parsed.validBytes,
          hadBytes: parsed.totalBytes,
        });
      }
      this.fileHandle = await this.fsImpl.open(this.eventsPath, "a");
      if (parsed.hadTornTail) {
        await this.fileHandle.sync();
        await syncDirectory(this.dir, this.fsImpl);
      } else if (!logExisted) {
        await syncDirectory(this.dir, this.fsImpl);
      }
    } catch (err) {
      await this.releaseResources();
      throw err;
    }
  }

  append(event: SessionEventInput): Promise<SessionAppendResult> {
    const run = async (): Promise<SessionAppendResult> => {
      if (this.writeFailure) {
        return {
          ok: false,
          code: this.poisonCode,
          message: this.writeFailure.message,
        };
      }
      if (this.closed || !this.fileHandle) {
        return {
          ok: false,
          code: "SESSION_READ_ONLY",
          message: "session handle is closed",
        };
      }
      const eventType = event.type as LiriEventType;
      if (!KNOWN_SESSION_EVENT_TYPES.has(eventType)) {
        throw new SessionFormatUnsupportedError(
          `unknown event type: ${String(event.type)}`,
          SESSION_FORMAT_ERROR_KIND.unknownEvent,
        );
      }
      const refusal = eventFormatVersionRefusal(event.schemaVersion);
      if (refusal) {
        throw new SessionFormatUnsupportedError(
          refusal,
          SESSION_FORMAT_ERROR_KIND.unsupportedSchema,
        );
      }
      if (typeof event.time !== "number" || !Number.isFinite(event.time)) {
        kernelMetrics.inc(KERNEL_METRIC.appendRejected);
        return {
          ok: false,
          code: "SESSION_INVARIANT_VIOLATION",
          message: "event time must be a finite number",
        };
      }
      if (!(await this.verifyOwnership())) {
        this.markOwnershipLost();
        kernelMetrics.inc(KERNEL_METRIC.appendRejected);
        return {
          ok: false,
          code: "SESSION_OWNERSHIP_LOST",
          message: this.writeFailure!.message,
        };
      }
      const seq = this.nextSeq;
      const fullEvent = {
        ...event,
        ...(this.generation >= 2
          ? { schemaVersion: event.schemaVersion ?? 1 }
          : {}),
        seq,
        sessionId: this.sessionId,
      } as LiriEvent;
      try {
        await this.fileHandle.write(toEventLine(fullEvent));
      } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err));
        this.writeFailure = failure;
        this.poisonCode = "SESSION_WRITE_FAILED";
        kernelMetrics.inc(KERNEL_METRIC.appendRejected);
        kernelMetrics.inc(KERNEL_METRIC.writerPoisoned);
        logger.warn("kernel: 事件写失败，写句柄已 poison", {
          sessionId: this.sessionId,
          seq,
          error: failure.message,
        });
        return {
          ok: false,
          code: "SESSION_WRITE_FAILED",
          message: failure.message,
        };
      }
      this.nextSeq = seq + 1;
      return { ok: true, seq };
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async flush(): Promise<void> {
    if (this.writeFailure) {
      throw this.writeFailure;
    }
    await this.writeChain;
    if (this.writeFailure) {
      throw this.writeFailure;
    }
    if (!(await this.verifyOwnership())) {
      this.markOwnershipLost();
      throw this.writeFailure!;
    }
    if (this.fileHandle) {
      try {
        await this.fileHandle.sync();
      } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err));
        this.writeFailure = failure;
        this.poisonCode = "SESSION_WRITE_FAILED";
        kernelMetrics.inc(KERNEL_METRIC.durabilityFlushFailed);
        kernelMetrics.inc(KERNEL_METRIC.writerPoisoned);
        logger.warn("kernel: 事件日志 fsync 失败，写句柄已 poison", {
          sessionId: this.sessionId,
          error: failure.message,
        });
        throw failure;
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    let flushError: unknown;
    try {
      if (!this.writeFailure) {
        await this.flush();
      }
    } catch (err) {
      // @ignore-catch — 暂存 flush 失败，finally 释放资源后再显式重抛
      flushError = err;
    } finally {
      this.closed = true;
      await this.releaseResources();
    }
    if (flushError !== undefined) throw flushError;
    if (this.writeFailure) throw this.writeFailure;
  }

  private async releaseResources(): Promise<void> {
    if (this.fileHandle) {
      try {
        await this.fileHandle.close();
      } catch (err) {
        logger.warn("kernel: 关闭事件文件句柄失败", {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.fileHandle = null;
    }
    if (this.lock) {
      await this.lock.release();
      this.lock = null;
    }
    this.onRelease();
  }
}

async function readLastSeqFromTail(
  fsImpl: typeof fs,
  filePath: string,
  sessionId: string,
): Promise<number> {
  if (!filePath.endsWith(".gz")) {
    try {
      await fsImpl.access(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const gzPath = `${filePath}.gz`;
        try {
          await fsImpl.access(gzPath);
          const indexed = await readCompressedLogIndex(gzPath, fsImpl);
          if (indexed) return indexed.lastSeq;
          return readLastSeqFromCompressed(gzPath, sessionId);
        } catch (gzErr) {
          if ((gzErr as NodeJS.ErrnoException).code === "ENOENT") return 0;
          throw gzErr;
        }
      }
      throw err;
    }
  } else {
    const indexed = await readCompressedLogIndex(filePath, fsImpl);
    if (indexed) return indexed.lastSeq;
    return readLastSeqFromCompressed(filePath, sessionId);
  }
  let st;
  try {
    st = await fsImpl.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  if (st.size === 0) return 0;
  const handle = await fsImpl.open(filePath, "r");
  try {
    let position = st.size;
    const chunks: Buffer[] = [];
    let total = 0;
    const maxTailBytes = 16 * 1024 * 1024 + 1;
    while (position > 0) {
      const len = Math.min(64 * 1024, position);
      position -= len;
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, position);
      chunks.unshift(buf);
      total += len;
      const text = Buffer.concat(chunks).toString("utf-8");
      const end = text.endsWith("\n")
        ? text.length
        : text.lastIndexOf("\n") + 1;
      if (end > 0) {
        const body = text.slice(0, end).replace(/\n+$/g, "");
        const lastNl = body.lastIndexOf("\n");
        const line = (lastNl >= 0 ? body.slice(lastNl + 1) : body).trim();
        if (line) {
          try {
            return parseEventLine(line, sessionId).seq;
          } catch (err) {
            if (position === 0 || total >= maxTailBytes) throw err;
          }
        } else if (position === 0) {
          return 0;
        }
      }
      if (position === 0) return 0;
      if (total >= maxTailBytes) {
        throw new SessionFormatUnsupportedError(
          "tail event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
      }
    }
    return 0;
  } finally {
    await handle.close();
  }
}

async function readLastSeqFromCompressed(
  gzPath: string,
  sessionId: string,
): Promise<number> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let lastSeq = 0;
  let tailLine: string | null = null;
  for await (const chunk of createReadStream(gzPath).pipe(createGunzip())) {
    const text = pending + decoder.write(chunk as Buffer);
    let start = 0;
    let nl = text.indexOf("\n", start);
    while (nl !== -1) {
      const line = text.slice(start, nl).trim();
      start = nl + 1;
      if (line) tailLine = line;
      nl = text.indexOf("\n", start);
    }
    pending = text.slice(start);
  }
  pending += decoder.end();
  if (pending.trim()) tailLine = pending.trim();
  if (tailLine) {
    lastSeq = parseEventLine(tailLine, sessionId).seq;
  }
  return lastSeq;
}

class JsonlSessionReader implements SessionReader {
  constructor(
    readonly sessionId: string,
    readonly generation: number,
    private readonly eventsPath: string,
    private readonly preloadedEvents?: readonly LiriEvent[],
    private readonly compressed: boolean = false,
    private readonly fsImpl: typeof fs = fs,
  ) {}

  private async *iteratePath(
    filePath: string,
    compressed: boolean,
  ): AsyncIterable<LiriEvent> {
    await this.fsImpl.access(filePath);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let lastSeq = 0;
    const maxLineBytes = 16 * 1024 * 1024;
    const stream = compressed
      ? createReadStream(filePath).pipe(createGunzip())
      : createReadStream(filePath);
    for await (const chunk of stream) {
      const text = pending + decoder.write(chunk as Buffer);
      let start = 0;
      let newline = text.indexOf("\n", start);
      while (newline !== -1) {
        const line = text.slice(start, newline).trim();
        start = newline + 1;
        if (line) {
          if (Buffer.byteLength(line, "utf-8") > maxLineBytes) {
            throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
          }
          const event = parseEventLine(line, this.sessionId);
          if (event.seq !== lastSeq + 1) {
            throw new SessionFormatUnsupportedError(
              `non-contiguous event seq: expected ${lastSeq + 1}, got ${event.seq}`,
              SESSION_FORMAT_ERROR_KIND.seqGap,
            );
          }
          lastSeq = event.seq;
          yield event;
        }
        newline = text.indexOf("\n", start);
      }
      pending = text.slice(start);
      if (Buffer.byteLength(pending, "utf-8") > maxLineBytes) {
        throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
      }
    }
    pending += decoder.end();
    // 只读句柄绝不改盘：仅最终物理尾半行忽略；已提交区域坏行已在上面 fail-closed
    if (
      pending.trim().length > 0 &&
      Buffer.byteLength(pending, "utf-8") > maxLineBytes
    ) {
      throw new SessionFormatUnsupportedError(
          "event line too large",
          SESSION_FORMAT_ERROR_KIND.eventTooLarge,
        );
    }
  }

  async *readAll(): AsyncIterable<LiriEvent> {
    if (this.preloadedEvents) {
      for (const event of this.preloadedEvents) yield event;
      return;
    }
    const alternate = this.compressed
      ? { path: this.eventsPath.slice(0, -3), compressed: false }
      : { path: `${this.eventsPath}.gz`, compressed: true };
    const candidates = [
      { path: this.eventsPath, compressed: this.compressed },
      alternate,
    ];
    let yieldedAny = false;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      let yieldedInAttempt = false;
      try {
        for await (const event of this.iteratePath(
          candidate.path,
          candidate.compressed,
        )) {
          yieldedInAttempt = true;
          yieldedAny = true;
          yield event;
        }
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (yieldedInAttempt || yieldedAny) throw err;
          if (i === candidates.length - 1) return;
          continue;
        }
        throw err;
      }
    }
  }

  async read(offset = 0, length?: number): Promise<LiriEvent[]> {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`invalid read offset: ${offset}`);
    }
    if (length !== undefined && (!Number.isInteger(length) || length < 0)) {
      throw new RangeError(`invalid read length: ${length}`);
    }
    const out: LiriEvent[] = [];
    let index = 0;
    for await (const event of this.readAll()) {
      if (length !== undefined && out.length >= length) break;
      if (index >= offset) out.push(event);
      index += 1;
    }
    return out;
  }

  async close(): Promise<void> {
    // 只读句柄无资源需释放
  }
}

export class JsonlSessionPersistence implements SessionPersistencePort {
  private readonly currentGeneration: number;
  private readonly chain: SessionFormatChain;
  private readonly preparedReadMigrations = new Map<
    string,
    { signature: string; migrated: LiriEvent[] }
  >();
  private readonly pendingReadMigrations = new Map<
    string,
    Promise<{ signature: string; migrated: LiriEvent[] }>
  >();
  private readonly fsImpl: typeof fs;

  constructor(
    private readonly rootDir: string,
    options: JsonlSessionPersistenceOptions = {},
  ) {
    this.currentGeneration =
      options.currentGeneration ?? SESSION_FORMAT_GENERATION;
    this.chain = compileSessionFormatChain(
      this.currentGeneration,
      options.migrations ??
        (this.currentGeneration >= 2
          ? [...SESSION_FORMAT_V2_MIGRATIONS]
          : []),
    );
    this.fsImpl = options.fs ?? fs;
  }

  private dirFor(sessionId: string): string {
    return path.join(this.rootDir, sessionDirName(sessionId));
  }

  async openForWrite(
    sessionId: string,
    _options?: { create?: boolean },
  ): Promise<SessionHandle> {
    const dir = this.dirFor(sessionId);
    if (activeWriters.has(dir)) {
      kernelMetrics.inc(KERNEL_METRIC.leaseConflict);
      throw new SessionAlreadyOwnedError(sessionId);
    }
    activeWriters.add(dir);
    const writer = new JsonlSessionWriter(
      sessionId,
      this.currentGeneration,
      dir,
      path.join(dir, eventsFileNameForGeneration(this.currentGeneration)),
      () => activeWriters.delete(dir),
      this.chain,
      this.currentGeneration,
      this.fsImpl,
    );
    try {
      await writer.init();
      return writer;
    } catch (err) {
      activeWriters.delete(dir);
      throw err;
    }
  }

  async openReadOnly(sessionId: string): Promise<SessionReader> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await fs.stat(dir);
      if (!st.isDirectory()) throw new SessionNotFoundError(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(sessionId);
      }
      throw err;
    }
    const storedGeneration = await readFormatGeneration(
      dir,
      this.currentGeneration,
    );
    const currentEventsPath = path.join(
      dir,
      eventsFileNameForGeneration(this.currentGeneration),
    );
    if (storedGeneration === this.currentGeneration) {
      const resolved = await resolveEventsReadPath(
        this.fsImpl,
        dir,
        this.currentGeneration,
      );
      return new JsonlSessionReader(
        sessionId,
        this.currentGeneration,
        resolved.path,
        undefined,
        resolved.compressed,
        this.fsImpl,
      );
    }
    // 只读迁移：在内存中按相邻链转换旧代事件，不修改旧文件/不发布新代。
    // 以源文件 stat 签名做单飞/缓存；源文件变化后签名失效并重新准备。
    const oldEventsPath = path.join(
      dir,
      eventsFileNameForGeneration(storedGeneration),
    );
    let sourcePath = oldEventsPath;
    let sourceStat;
    try {
      sourceStat = await this.fsImpl.stat(oldEventsPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      sourcePath = `${oldEventsPath}.gz`;
      try {
        sourceStat = await this.fsImpl.stat(sourcePath);
      } catch (gzErr) {
        if ((gzErr as NodeJS.ErrnoException).code !== "ENOENT") throw gzErr;
        sourceStat = null;
      }
    }
    const signature = sourceStat
      ? `${sourcePath}:${sourceStat.size}:${sourceStat.mtimeMs}`
      : `${sourcePath}:empty`;
    const cacheKey = `${sessionId}:${storedGeneration}`;
    let prepared = this.preparedReadMigrations.get(cacheKey);
    if (!prepared || prepared.signature !== signature) {
      const pendingKey = `${cacheKey}:${signature}`;
      let pending = this.pendingReadMigrations.get(pendingKey);
      if (!pending) {
        pending = (async () => {
          let oldBuffer: Buffer;
          try {
            oldBuffer = await readMaybeCompressedBuffer(
              this.fsImpl,
              oldEventsPath,
            );
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            oldBuffer = Buffer.alloc(0);
          }
          const parsed = parseLogBuffer(oldBuffer, sessionId);
          const migrated = this.chain.migrateEvents(
            parsed.events,
            storedGeneration,
          );
          const entry = { signature, migrated };
          const current = this.preparedReadMigrations.get(cacheKey);
          if (!current || current.signature === signature) {
            this.preparedReadMigrations.delete(cacheKey);
            this.preparedReadMigrations.set(cacheKey, entry);
            const maxPrepared = 16;
            while (this.preparedReadMigrations.size > maxPrepared) {
              const oldest = this.preparedReadMigrations.keys().next()
                .value as string | undefined;
              if (oldest === undefined) break;
              this.preparedReadMigrations.delete(oldest);
            }
          }
          return entry;
        })();
        this.pendingReadMigrations.set(pendingKey, pending);
        const cleanup = () => {
          if (this.pendingReadMigrations.get(pendingKey) === pending) {
            this.pendingReadMigrations.delete(pendingKey);
          }
        };
        // 同时注册 fulfilled/rejected 处理，避免 finally 派生 promise 产生 unhandled rejection
        void pending.then(cleanup, cleanup);
      }
      prepared = await pending;
    }
    return new JsonlSessionReader(
      sessionId,
      this.currentGeneration,
      currentEventsPath,
      prepared.migrated,
      false,
      this.fsImpl,
    );
  }

  /**
   * 维护操作独占写租约：持有跨进程 writer lock（fencing token）期间执行回调，
   * 不打开可追加句柄，因此不会产生未发布 append 状态。
   */
  async withSessionWriteLease<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await this.fsImpl.stat(dir);
      if (!st.isDirectory()) throw new SessionNotFoundError(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(sessionId);
      }
      throw err;
    }
    if (activeWriters.has(dir)) {
      kernelMetrics.inc(KERNEL_METRIC.leaseConflict);
      throw new SessionAlreadyOwnedError(sessionId);
    }
    const lock = await acquireWriterLock(dir, this.fsImpl);
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }

  async stat(sessionId: string): Promise<{
    sessionId: string;
    generation: number;
    lastSeq: number;
    sizeBytes: number;
  }> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await this.fsImpl.stat(dir);
      if (!st.isDirectory()) throw new SessionNotFoundError(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(sessionId);
      }
      throw err;
    }
    const storedGeneration = await readFormatGeneration(
      dir,
      this.currentGeneration,
    );
    this.chain.plan(storedGeneration);
    const eventsPath = path.join(
      dir,
      eventsFileNameForGeneration(storedGeneration),
    );
    let lastSeq = 0;
    let sizeBytes = 0;
    try {
      const st = await this.fsImpl.stat(eventsPath);
      sizeBytes = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          const gz = await this.fsImpl.stat(`${eventsPath}.gz`);
          sizeBytes = gz.size;
        } catch (gzErr) {
          if ((gzErr as NodeJS.ErrnoException).code !== "ENOENT") throw gzErr;
        }
      } else {
        throw err;
      }
    }
    try {
      lastSeq = await readLastSeqFromTail(this.fsImpl, eventsPath, sessionId);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return {
      sessionId,
      generation: storedGeneration,
      lastSeq,
      sizeBytes,
    };
  }

  async verifyFormat(sessionId: string): Promise<{
    sessionId: string;
    storedGeneration: number;
    targetGeneration: number;
    currentFileExists: boolean;
    eventCount: number;
    lastSeq: number;
  }> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await this.fsImpl.stat(dir);
      if (!st.isDirectory()) throw new SessionNotFoundError(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(sessionId);
      }
      throw err;
    }
    const storedGeneration = await readFormatGeneration(
      dir,
      this.currentGeneration,
    );
    this.chain.plan(storedGeneration);
    const storedEventsPath = path.join(
      dir,
      eventsFileNameForGeneration(storedGeneration),
    );
    let eventCount = 0;
    let lastSeq = 0;
    if (storedGeneration === this.currentGeneration) {
      const scanned = await scanEventsPathStreaming(
        this.fsImpl,
        storedEventsPath,
        sessionId,
      );
      if (scanned !== null) {
        eventCount = scanned.eventCount;
        lastSeq = scanned.lastSeq;
      }
    } else {
      let buffer: Buffer;
      try {
        buffer = await readMaybeCompressedBuffer(this.fsImpl, storedEventsPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        buffer = Buffer.alloc(0);
      }
      const parsed = parseLogBuffer(buffer, sessionId);
      const migrated = this.chain.migrateEvents(
        parsed.events,
        storedGeneration,
      );
      eventCount = migrated.length;
      lastSeq = migrated.length > 0 ? migrated[migrated.length - 1].seq : 0;
    }
    try {
      const formatRaw = await this.fsImpl.readFile(
        path.join(dir, KERNEL_FORMAT_FILE),
        "utf-8",
      );
      const manifest = verifyFormatManifest({
        generation: storedGeneration,
        eventCount,
        lastSeq,
        formatRaw,
      });
      if (!manifest.valid) {
        throw new SessionFormatUnsupportedError(
          `format manifest mismatch: ${manifest.reason}`,
          SESSION_FORMAT_ERROR_KIND.manifestMismatch,
        );
      }
    } catch (err) {
      if (
        err instanceof SessionFormatUnsupportedError ||
        (err as NodeJS.ErrnoException).code !== "ENOENT"
      ) {
        throw err;
      }
      // @ignore-catch — format.json 缺失已由 readFormatGeneration 前序校验，不重复报错
    }
    let currentFileExists = storedGeneration === this.currentGeneration;
    if (!currentFileExists) {
      try {
        await this.fsImpl.access(
          path.join(dir, eventsFileNameForGeneration(this.currentGeneration)),
        );
        currentFileExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return {
      sessionId,
      storedGeneration,
      targetGeneration: this.currentGeneration,
      currentFileExists,
      eventCount,
      lastSeq,
    };
  }

  async rollbackGeneration(
    sessionId: string,
    targetGeneration: number,
    options: { apply?: boolean } = {},
  ): Promise<{
    sessionId: string;
    fromGeneration: number;
    toGeneration: number;
    applied: boolean;
    backupPath?: string;
  }> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await this.fsImpl.stat(dir);
      if (!st.isDirectory()) throw new SessionNotFoundError(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(sessionId);
      }
      throw err;
    }
    if (!Number.isInteger(targetGeneration) || targetGeneration < 1) {
      throw new SessionFormatUnsupportedError(
        `invalid target generation: ${String(targetGeneration)}`,
        SESSION_FORMAT_ERROR_KIND.migrationConfig,
      );
    }
    const storedGeneration = await readFormatGeneration(
      dir,
      this.currentGeneration,
    );
    if (targetGeneration >= storedGeneration) {
      throw new SessionFormatUnsupportedError(
        `target generation v${targetGeneration} must be older than stored v${storedGeneration}`,
        SESSION_FORMAT_ERROR_KIND.targetConflict,
      );
    }
    const targetPath = path.join(
      dir,
      eventsFileNameForGeneration(targetGeneration),
    );
    let targetBuffer: Buffer;
    try {
      targetBuffer = await readMaybeCompressedBuffer(this.fsImpl, targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionFormatUnsupportedError(
          `target generation events file missing: v${targetGeneration}`,
          SESSION_FORMAT_ERROR_KIND.missingFormat,
        );
      }
      throw err;
    }
    parseLogBuffer(targetBuffer, sessionId);
    if (options.apply !== true) {
      return {
        sessionId,
        fromGeneration: storedGeneration,
        toGeneration: targetGeneration,
        applied: false,
      };
    }
    return this.withSessionWriteLease(sessionId, async () => {
      const currentGenerationAtApply = await readFormatGeneration(
        dir,
        this.currentGeneration,
      );
      if (currentGenerationAtApply !== storedGeneration) {
        throw new SessionFormatUnsupportedError(
          `format generation changed during rollback: ${currentGenerationAtApply} != ${storedGeneration}`,
          SESSION_FORMAT_ERROR_KIND.targetConflict,
        );
      }
      const formatPath = path.join(dir, KERNEL_FORMAT_FILE);
      const backupPath = `${formatPath}.bak.${Date.now()}.${randomUUID()}`;
      await this.fsImpl.copyFile(formatPath, backupPath);
      await writeFileDurable(
        this.fsImpl,
        formatPath,
        JSON.stringify({ generation: targetGeneration }, null, 2),
        dir,
      );
      return {
        sessionId,
        fromGeneration: storedGeneration,
        toGeneration: targetGeneration,
        applied: true,
        backupPath,
      };
    });
  }

  async delete(sessionId: string): Promise<void> {
    const dir = this.dirFor(sessionId);
    try {
      const st = await this.fsImpl.stat(dir);
      if (!st.isDirectory()) {
        await this.fsImpl.rm(dir, { recursive: true, force: true });
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    await this.withSessionWriteLease(sessionId, async () => {
      const journalPath = deleteMaintenanceJournalPath(sessionId, this.rootDir);
      await writeMaintenanceJournal(journalPath, {
        version: 1,
        kind: MAINTENANCE_JOURNAL_KIND.delete,
        phase: MAINTENANCE_JOURNAL_PHASE.prepared,
        sessionId,
        startedAt: Date.now(),
        outputPath: dir,
      });
      try {
        await this.fsImpl.rm(dir, { recursive: true, force: true });
        await clearMaintenanceJournal(journalPath);
      } catch (err) {
        logger.warn("kernel: 删除会话失败，保留 delete journal 供诊断", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    });
  }

  async list(): Promise<SessionSummaryView[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.rootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const result: SessionSummaryView[] = [];
    for (const entry of entries) {
      if (!entry.startsWith("s_")) continue;
      const sessionId = decodeURIComponent(entry.slice(2));
      const dir = path.join(this.rootDir, entry);
      try {
        const storedGeneration = await readFormatGeneration(
          dir,
          this.currentGeneration,
        );
        this.chain.plan(storedGeneration);
        let lastSeq = 0;
        try {
          lastSeq = await readLastSeqFromTail(
            this.fsImpl,
            path.join(dir, eventsFileNameForGeneration(storedGeneration)),
            sessionId,
          );
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        result.push({
          sessionId,
          generation: this.currentGeneration,
          lastSeq,
        });
      } catch (err) {
        logger.warn("kernel: 跳过不可读会话目录", {
          entry,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }
}
