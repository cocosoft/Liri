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
import path from "path";
import { randomUUID } from "node:crypto";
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

const logger = getLogger("session:kernel:jsonl");

const KERNEL_EVENTS_FILE = "events.jsonl";
const KERNEL_FORMAT_FILE = "format.json";
const KERNEL_WRITER_LOCK_FILE = ".writer.lock";

/** 进程内同会话写句柄占用表（跨句柄同进程也不能双写） */
const activeWriters = new Set<string>();

interface WriterLockPayload {
  pid: number;
  startedAt: number;
  /** 当前进程启动时间，用于识别同 pid 复用的崩溃残留锁 */
  processStartedAt: number;
  /** 每次加锁唯一令牌，释放时校验所有权，避免误删他人的新锁 */
  nonce: string;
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

function toEventLine(event: LiriEvent): string {
  return `${JSON.stringify(event)}\n`;
}

function parseEventLine(raw: string, expectedSessionId: string): LiriEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SessionFormatUnsupportedError(
      `malformed event JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new SessionFormatUnsupportedError("event line is not an object");
  }
  const event = parsed as Partial<LiriEvent>;
  if (
    typeof event.type !== "string" ||
    !KNOWN_SESSION_EVENT_TYPES.has(event.type)
  ) {
    throw new SessionFormatUnsupportedError(
      `unknown event type: ${String(event.type)}`,
    );
  }
  const refusal = eventFormatVersionRefusal(event.schemaVersion);
  if (refusal) throw new SessionFormatUnsupportedError(refusal);
  if (
    typeof event.seq !== "number" ||
    !Number.isFinite(event.seq) ||
    event.seq <= 0
  ) {
    throw new SessionFormatUnsupportedError("invalid event seq");
  }
  if (typeof event.sessionId !== "string" || event.sessionId.length === 0) {
    throw new SessionFormatUnsupportedError("invalid event sessionId");
  }
  if (event.sessionId !== expectedSessionId) {
    throw new SessionFormatUnsupportedError(
      `event sessionId mismatch: ${event.sessionId} != ${expectedSessionId}`,
    );
  }
  return event as LiriEvent;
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
    if (event.seq <= lastSeq) {
      throw new SessionFormatUnsupportedError(
        `non-monotonic event seq: ${event.seq} <= ${lastSeq}`,
      );
    }
    lastSeq = event.seq;
    events.push(event);
  }
  return { events, lastSeq, validBytes, hadTornTail };
}

async function readFormatGeneration(dir: string): Promise<number> {
  const formatPath = path.join(dir, KERNEL_FORMAT_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(formatPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SessionFormatUnsupportedError("missing format.json");
    }
    throw err;
  }
  let parsed: { generation?: unknown };
  try {
    parsed = JSON.parse(raw) as { generation?: unknown };
  } catch {
    throw new SessionFormatUnsupportedError("invalid format.json");
  }
  if (typeof parsed.generation !== "number") {
    throw new SessionFormatUnsupportedError("format.json missing generation");
  }
  if (parsed.generation > SESSION_FORMAT_GENERATION) {
    throw new SessionFormatUnsupportedError(
      `future format generation: ${parsed.generation}`,
    );
  }
  if (parsed.generation !== SESSION_FORMAT_GENERATION) {
    throw new SessionFormatUnsupportedError(
      `unsupported format generation: ${parsed.generation}`,
    );
  }
  return parsed.generation;
}

interface LockHandle {
  lockPath: string;
  release: () => Promise<void>;
}

async function acquireWriterLock(dir: string): Promise<LockHandle> {
  const lockPath = path.join(dir, KERNEL_WRITER_LOCK_FILE);
  const payload: WriterLockPayload = {
    pid: process.pid,
    startedAt: Date.now(),
    processStartedAt: currentProcessStartedAt(),
    nonce: randomUUID(),
  };
  const payloadRaw = JSON.stringify(payload);
  const tryCreate = async (): Promise<boolean> => {
    try {
      const fh = await fs.open(lockPath, "wx");
      try {
        await fh.writeFile(payloadRaw, "utf-8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };
  let created = await tryCreate();
  if (!created) {
    // 跨进程锁：仅当锁记录确认属于已死亡/旧代次写者时才回收陈旧锁
    let staleRaw: string | null = null;
    try {
      const raw = await fs.readFile(lockPath, "utf-8");
      const info = JSON.parse(raw) as Partial<WriterLockPayload>;
      if (!isLockPayloadAlive(info)) staleRaw = raw;
    } catch (err) {
      logger.warn("kernel: 锁文件内容无法解析，按仍被占有处理", {
        lockPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (staleRaw !== null) {
      // 二次核对仍为同一份陈旧内容，降低并发回收时误删新锁的窗口
      let currentRaw: string | null = null;
      try {
        currentRaw = await fs.readFile(lockPath, "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn("kernel: 复核陈旧写锁失败，按仍被占有处理", {
            lockPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (currentRaw === staleRaw) {
        try {
          await fs.unlink(lockPath);
        } catch (err) {
          logger.warn("kernel: 清理陈旧写锁失败", {
            lockPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        created = await tryCreate();
      }
    }
  }
  if (!created) {
    throw new SessionAlreadyOwnedError(path.basename(dir));
  }
  return {
    lockPath,
    release: async () => {
      try {
        const raw = await fs.readFile(lockPath, "utf-8");
        if (raw !== payloadRaw) {
          logger.warn("kernel: 写锁已被其他写者替换，跳过释放", { lockPath });
          return;
        }
        await fs.unlink(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        logger.warn("kernel: 释放写锁失败", {
          lockPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}

class JsonlSessionWriter implements SessionHandle {
  private closed = false;
  private nextSeq: number;
  private writeChain: Promise<void> = Promise.resolve();
  private lock: LockHandle | null = null;
  private fileHandle: Awaited<ReturnType<typeof fs.open>> | null = null;

  constructor(
    readonly sessionId: string,
    readonly generation: number,
    private readonly dir: string,
    private readonly eventsPath: string,
    private readonly onRelease: () => void,
  ) {
    this.nextSeq = 1;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    this.lock = await acquireWriterLock(this.dir);
    try {
      const formatPath = path.join(this.dir, KERNEL_FORMAT_FILE);
      try {
        await fs.access(formatPath);
        await readFormatGeneration(this.dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        await fs.writeFile(
          formatPath,
          JSON.stringify({ generation: SESSION_FORMAT_GENERATION }),
          "utf-8",
        );
      }

      let logBuffer: Buffer;
      try {
        logBuffer = await fs.readFile(this.eventsPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        logBuffer = Buffer.alloc(0);
      }
      const parsed = parseLogBuffer(logBuffer, this.sessionId);
      this.nextSeq = parsed.lastSeq + 1;
      if (parsed.hadTornTail) {
        // 只截断物理尾半行；中部损坏已由 parseLogBuffer 抛错 fail-closed
        await fs.truncate(this.eventsPath, parsed.validBytes);
        logger.warn("kernel: 已截断物理尾半行（torn-tail）", {
          sessionId: this.sessionId,
          validBytes: parsed.validBytes,
          hadBytes: logBuffer.length,
        });
      }
      this.fileHandle = await fs.open(this.eventsPath, "a");
    } catch (err) {
      await this.releaseResources();
      throw err;
    }
  }

  append(event: SessionEventInput): Promise<SessionAppendResult> {
    const run = async (): Promise<SessionAppendResult> => {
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
        );
      }
      const refusal = eventFormatVersionRefusal(event.schemaVersion);
      if (refusal) throw new SessionFormatUnsupportedError(refusal);
      if (typeof event.time !== "number" || !Number.isFinite(event.time)) {
        return {
          ok: false,
          code: "SESSION_INVARIANT_VIOLATION",
          message: "event time must be a finite number",
        };
      }
      const seq = this.nextSeq++;
      const fullEvent = {
        ...event,
        seq,
        sessionId: this.sessionId,
      } as LiriEvent;
      await this.fileHandle.write(toEventLine(fullEvent));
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
    await this.writeChain;
    if (this.fileHandle) {
      await this.fileHandle.sync();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.flush();
    } finally {
      this.closed = true;
      await this.releaseResources();
    }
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

class JsonlSessionReader implements SessionReader {
  constructor(
    readonly sessionId: string,
    readonly generation: number,
    private readonly eventsPath: string,
  ) {}

  async *readAll(): AsyncIterable<LiriEvent> {
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(this.eventsPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    // 只读句柄绝不改盘：尾部半行忽略，其余逐行 fail-closed 解析
    const parsed = parseLogBuffer(buffer, this.sessionId);
    for (const event of parsed.events) {
      yield event;
    }
  }

  async close(): Promise<void> {
    // 只读句柄无资源需释放
  }
}

export class JsonlSessionPersistence implements SessionPersistencePort {
  constructor(private readonly rootDir: string) {}

  private dirFor(sessionId: string): string {
    return path.join(this.rootDir, sessionDirName(sessionId));
  }

  async openForWrite(
    sessionId: string,
    _options?: { create?: boolean },
  ): Promise<SessionHandle> {
    const dir = this.dirFor(sessionId);
    if (activeWriters.has(dir)) {
      throw new SessionAlreadyOwnedError(sessionId);
    }
    activeWriters.add(dir);
    const writer = new JsonlSessionWriter(
      sessionId,
      SESSION_FORMAT_GENERATION,
      dir,
      path.join(dir, KERNEL_EVENTS_FILE),
      () => activeWriters.delete(dir),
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
    const generation = await readFormatGeneration(dir);
    return new JsonlSessionReader(
      sessionId,
      generation,
      path.join(dir, KERNEL_EVENTS_FILE),
    );
  }

  async delete(sessionId: string): Promise<void> {
    const dir = this.dirFor(sessionId);
    if (activeWriters.has(dir)) {
      throw new SessionAlreadyOwnedError(sessionId);
    }
    await fs.rm(dir, { recursive: true, force: true });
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
        const generation = await readFormatGeneration(dir);
        let lastSeq = 0;
        try {
          const buffer = await fs.readFile(path.join(dir, KERNEL_EVENTS_FILE));
          lastSeq = parseLogBuffer(buffer, sessionId).lastSeq;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        result.push({ sessionId, generation, lastSeq });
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
