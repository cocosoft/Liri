import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimiter {
  consume(
    key: string,
    limit: number,
    windowMs: number
  ): RateLimitDecision | Promise<RateLimitDecision>;
}

export class StoreRateLimiter implements RateLimiter {
  constructor(
    private readonly store: {
      consumeRateLimit(
        key: string,
        limit: number,
        windowMs: number,
        now: number
      ): RateLimitDecision;
    },
    private readonly now: () => number
  ) {}

  consume(key: string, limit: number, windowMs: number): RateLimitDecision {
    return this.store.consumeRateLimit(key, limit, windowMs, this.now());
  }
}

export class FixedWindowRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number) {}

  consume(key: string, limit: number, windowMs: number): RateLimitDecision {
    if (!Number.isFinite(limit) || limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const safeWindowMs = Math.max(1000, windowMs);
    const current = this.now();
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= current) {
      this.buckets.set(key, { count: 1, resetAt: current + safeWindowMs });
      this.prune(current);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((existing.resetAt - current) / 1000)
        ),
      };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(now: number): void {
    if (this.buckets.size < 10000) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    if (this.buckets.size >= 10000) {
      for (const key of this.buckets.keys()) {
        if (this.buckets.size < 10000) break;
        this.buckets.delete(key);
      }
    }
  }
}

type RespValue =
  | string
  | number
  | null
  | RespValue[]
  | { error: string };

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function encodeCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    parts.push(`$${Buffer.byteLength(arg, 'utf8')}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

function parseRespValue(
  buffer: Buffer,
  offset: number
): { value: RespValue; next: number } | null {
  if (offset >= buffer.length) return null;
  const prefix = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const line = buffer.subarray(offset + 1, lineEnd).toString('utf8');
  const afterLine = lineEnd + 2;
  if (prefix === '+') {
    return { value: line, next: afterLine };
  }
  if (prefix === '-') {
    return { value: { error: line }, next: afterLine };
  }
  if (prefix === ':') {
    return { value: Number(line), next: afterLine };
  }
  if (prefix === '$') {
    const length = Number(line);
    if (!Number.isInteger(length)) return null;
    if (length === -1) return { value: null, next: afterLine };
    if (afterLine + length + 2 > buffer.length) return null;
    const value = buffer
      .subarray(afterLine, afterLine + length)
      .toString('utf8');
    return { value, next: afterLine + length + 2 };
  }
  if (prefix === '*') {
    const count = Number(line);
    if (!Number.isInteger(count)) return null;
    if (count === -1) return { value: null, next: afterLine };
    const values: RespValue[] = [];
    let cursor = afterLine;
    for (let index = 0; index < count; index += 1) {
      const parsed = parseRespValue(buffer, cursor);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.next;
    }
    return { value: values, next: cursor };
  }
  return null;
}

const REDIS_RATE_LIMIT_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

export interface RedisRateLimiterOptions {
  url: string;
  keyPrefix?: string;
  commandTimeoutMs?: number;
  now?: () => number;
  fallback?: RateLimiter;
}

export class RedisRateLimiter implements RateLimiter {
  private readonly url: URL;
  private readonly keyPrefix: string;
  private readonly commandTimeoutMs: number;
  private readonly fallback: RateLimiter;
  private readonly host: string;
  private readonly port: number;
  private readonly username: string;
  private readonly password: string;
  private readonly database: number;
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private pending: PendingCommand[] = [];
  private connecting: Promise<void> | null = null;
  private ready = false;

  constructor(options: RedisRateLimiterOptions) {
    this.url = new URL(options.url);
    if (this.url.protocol !== 'redis:' && this.url.protocol !== 'rediss:') {
      throw new Error('unsupported_redis_url');
    }
    this.host = this.url.hostname;
    this.port = this.url.port ? Number(this.url.port) : 6379;
    this.username = decodeURIComponent(this.url.username);
    this.password = decodeURIComponent(this.url.password);
    const database = this.url.pathname.replace(/^\//, '');
    this.database = database ? Number(database) : 0;
    if (!Number.isInteger(this.database) || this.database < 0) {
      throw new Error('invalid_redis_database');
    }
    this.keyPrefix = options.keyPrefix ?? 'cloud-auth:rate:';
    this.commandTimeoutMs = options.commandTimeoutMs ?? 3_000;
    this.fallback =
      options.fallback ?? new FixedWindowRateLimiter(options.now ?? Date.now);
  }

  async consume(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitDecision> {
    if (!Number.isFinite(limit) || limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const safeWindowMs = Math.max(1000, Math.floor(windowMs));
    try {
      const result = await this.command([
        'EVAL',
        REDIS_RATE_LIMIT_SCRIPT,
        '1',
        `${this.keyPrefix}${key}`,
        String(safeWindowMs),
      ]);
      if (
        !Array.isArray(result) ||
        typeof result[0] !== 'number' ||
        typeof result[1] !== 'number'
      ) {
        throw new Error('invalid_redis_rate_limit_response');
      }
      const [count, ttlMs] = result;
      if (count > limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil(Math.max(ttlMs, 0) / 1000)
          ),
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    } catch {
      return this.fallback.consume(key, limit, windowMs);
    }
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.connecting = null;
    this.buffer = Buffer.alloc(0);
    const pending = this.pending.splice(0);
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('redis_closed'));
    }
    socket?.destroy();
  }

  private ensureConnected(): Promise<void> {
    if (this.ready && this.socket) return Promise.resolve();
    if (this.connecting) return this.connecting;
    const connecting = new Promise<void>((resolve, reject) => {
      const socket =
        this.url.protocol === 'rediss:'
          ? tlsConnect({ host: this.host, port: this.port })
          : netConnect({ host: this.host, port: this.port });
      this.socket = socket;
      this.buffer = Buffer.alloc(0);
      let settled = false;
      const fail = (error: Error) => {
        this.handleDisconnect(error);
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      socket.on('data', (chunk: Buffer) => this.handleData(chunk));
      socket.on('error', (error: Error) => fail(error));
      socket.on('close', () =>
        fail(new Error('redis_disconnected'))
      );
      const readyEvent =
        this.url.protocol === 'rediss:' ? 'secureConnect' : 'connect';
      socket.once(readyEvent, () => {
        void (async () => {
          try {
            if (this.password) {
              const authArgs = this.username
                ? ['AUTH', this.username, this.password]
                : ['AUTH', this.password];
              await this.sendCommand(authArgs);
            }
            if (this.database > 0) {
              await this.sendCommand(['SELECT', String(this.database)]);
            }
            this.ready = true;
            this.connecting = null;
            settled = true;
            resolve();
          } catch (error) {
            const failure =
              error instanceof Error ? error : new Error('redis_auth_failed');
            this.handleDisconnect(failure);
            if (!settled) {
              settled = true;
              reject(failure);
            }
          }
        })();
      });
    });
    this.connecting = connecting;
    return connecting;
  }

  private async command(args: string[]): Promise<RespValue> {
    await this.ensureConnected();
    return this.sendCommand(args);
  }

  private sendCommand(args: string[]): Promise<RespValue> {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(new Error('redis_not_connected'));
    }
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const timeoutError = new Error('redis_command_timeout');
        socket.destroy(timeoutError);
        this.handleDisconnect(timeoutError);
      }, this.commandTimeoutMs);
      this.pending.push({ resolve, reject, timer });
      try {
        socket.write(encodeCommand(args));
      } catch (error) {
        clearTimeout(timer);
        this.pending.pop();
        reject(error instanceof Error ? error : new Error('redis_write_failed'));
      }
    });
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length > 0) {
      const parsed = parseRespValue(this.buffer, 0);
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.next);
      const entry = this.pending.shift();
      if (!entry) continue;
      clearTimeout(entry.timer);
      if (
        parsed.value &&
        typeof parsed.value === 'object' &&
        !Array.isArray(parsed.value) &&
        'error' in parsed.value
      ) {
        entry.reject(new Error(`redis_error:${parsed.value.error}`));
      } else {
        entry.resolve(parsed.value);
      }
    }
  }

  private handleDisconnect(error: Error): void {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.ready = false;
    this.connecting = null;
    this.buffer = Buffer.alloc(0);
    const pending = this.pending.splice(0);
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
