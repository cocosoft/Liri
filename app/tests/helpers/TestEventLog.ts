/**
 * 测试用轻量事件日志（替代已退休的 legacy TestEventLog）。
 * 仅提供测试需要的 append/read/getTailSeq/appendBatch/getFilePath/exists 语义。
 */
import fs from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { resolveDataDir } from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';

interface ReadQuery {
  fromSeq?: number;
  toSeq?: number;
  limit?: number;
  types?: readonly string[];
}

export class TestEventLog {
  private readonly filePath: string;

  constructor(
    private readonly sessionId: string,
    private readonly worktreeHash = 'default',
    sessionsRoot?: string
  ) {
    const root = sessionsRoot ?? join(resolveDataDir(), 'sessions');
    this.filePath = path.join(
      root,
      this.worktreeHash,
      sessionId,
      'events.jsonl'
    );
  }

  getFilePath(): string {
    return this.filePath;
  }

  exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  private load(): LiriEvent[] {
    if (!fs.existsSync(this.filePath)) return [];
    const raw = fs.readFileSync(this.filePath, 'utf-8');
    const events: LiriEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as LiriEvent);
      } catch {
        // 测试桩忽略坏行（坏行由内核测试覆盖）
      }
    }
    return events;
  }

  async getTailSeq(): Promise<number> {
    const events = this.load();
    return events.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
  }

  async read(query: ReadQuery = {}): Promise<LiriEvent[]> {
    const events = this.load().filter((event) => {
      if (query.fromSeq !== undefined && event.seq < query.fromSeq)
        return false;
      if (query.toSeq !== undefined && event.seq > query.toSeq) return false;
      if (query.types && !query.types.includes(event.type)) return false;
      return true;
    });
    const limit = query.limit ?? 100_000;
    return events.slice(0, limit);
  }

  async append(event: LiriEvent): Promise<{
    ok: boolean;
    seq?: number;
    tailSeq: number;
    reason?: string;
    correctedSeq?: number;
  }> {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      return {
        ok: false,
        reason: 'session-dir-missing',
        tailSeq: await this.getTailSeq(),
      };
    }
    const tail = await this.getTailSeq();
    let seq = event.seq;
    let correctedSeq: number | undefined;
    if (!Number.isFinite(seq) || seq <= 0) {
      seq = tail + 1;
    } else if (seq <= tail) {
      seq = tail + 1;
      correctedSeq = seq;
    }
    const next = {
      ...event,
      seq,
      sessionId: event.sessionId ?? this.sessionId,
    };
    fs.appendFileSync(this.filePath, `${JSON.stringify(next)}\n`, 'utf-8');
    return {
      ok: true,
      seq,
      tailSeq: seq,
      ...(correctedSeq ? { correctedSeq } : {}),
    };
  }

  async appendBatch(events: readonly LiriEvent[]): Promise<{
    ok: boolean;
    appended: number;
    rejected: number;
  }> {
    let appended = 0;
    let rejected = 0;
    for (const event of events) {
      const r = await this.append(event);
      if (r.ok) appended += 1;
      else rejected += 1;
    }
    return { ok: rejected === 0, appended, rejected };
  }

  async flush(): Promise<void> {}
  async close(): Promise<void> {}
}
