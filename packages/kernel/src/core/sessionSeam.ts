/**
 * K2-0：内存 SessionSeam provider（参考实现）。
 *
 * 以 K1 EventLog 为底座提供 append/events/project/subscribe 契约；
 * 不持久化（持久化由 infra/app 的 store provider 注入替换）。
 */

import { EventLog } from './capabilitySeam';
import type {
  SessionEventInput,
  SessionEventRecord,
  SessionProjection,
  SessionSeam,
} from './seamContracts';

interface SessionChannel {
  readonly log: EventLog<string, unknown>;
  readonly listeners: Set<(event: SessionEventRecord) => void>;
}

export class InMemorySessionSeam implements SessionSeam {
  private readonly sessions = new Map<string, SessionChannel>();

  private channel(sessionId: string): SessionChannel {
    let channel = this.sessions.get(sessionId);
    if (!channel) {
      const listeners = new Set<(event: SessionEventRecord) => void>();
      const log = new EventLog<string, unknown>();
      channel = { log, listeners };
      log.subscribe((entry) => {
        const record: SessionEventRecord = {
          seq: entry.seq,
          type: entry.type,
          payload: entry.payload,
          at: entry.at,
        };
        for (const listener of [...listeners]) listener(record);
      });
      this.sessions.set(sessionId, channel);
    }
    return channel;
  }

  append(sessionId: string, event: SessionEventInput): SessionEventRecord {
    const channel = this.channel(sessionId);
    const entry = channel.log.append(event.type, event.payload);
    return {
      seq: entry.seq,
      type: entry.type,
      payload: entry.payload,
      at: entry.at,
    };
  }

  events(sessionId: string): readonly SessionEventRecord[] {
    const channel = this.sessions.get(sessionId);
    if (!channel) return [];
    return channel.log.events().map((entry) => ({
      seq: entry.seq,
      type: entry.type,
      payload: entry.payload,
      at: entry.at,
    }));
  }

  project<TState>(
    sessionId: string,
    projection: SessionProjection<TState>
  ): TState {
    return this.events(sessionId).reduce(
      (state, event) => projection.fold(state, event),
      projection.initial
    );
  }

  subscribe(
    sessionId: string,
    listener: (event: SessionEventRecord) => void
  ): () => void {
    const channel = this.channel(sessionId);
    channel.listeners.add(listener);
    return () => channel.listeners.delete(listener);
  }
}
