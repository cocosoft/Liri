import type { LiriEvent } from '../types/events';
import type { SessionLogStats } from './SessionLogStatsProjection';
import { deriveSessionLogStats } from './SessionLogStatsProjection';
import type { SessionTurnOutline } from './SessionTurnOutlineProjection';
import { deriveSessionTurnOutline } from './SessionTurnOutlineProjection';

export interface SessionProjectionContext {
  generation?: number;
}

export interface SessionProjectionDefinition<T> {
  key: string;
  stateVersion: number;
  derive(events: readonly LiriEvent[], context?: SessionProjectionContext): T;
}

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * 2026-12-25：通用会话投影注册表（对标 DSH session-projection）。
 * 只登记可重建的派生投影：key 唯一、stateVersion 显式、未知 key fail-closed。
 */
export class SessionProjectionRegistry {
  private readonly definitions = new Map<
    string,
    SessionProjectionDefinition<unknown>
  >();

  register<T>(definition: SessionProjectionDefinition<T>): void {
    if (
      typeof definition.key !== 'string' ||
      !KEY_PATTERN.test(definition.key)
    ) {
      throw new Error(
        `invalid session projection key: ${String(definition.key)}`
      );
    }
    if (
      !Number.isInteger(definition.stateVersion) ||
      definition.stateVersion < 1
    ) {
      throw new Error(
        `invalid session projection stateVersion for ${definition.key}: ${String(definition.stateVersion)}`
      );
    }
    if (this.definitions.has(definition.key)) {
      throw new Error(`duplicate session projection key: ${definition.key}`);
    }
    this.definitions.set(
      definition.key,
      definition as SessionProjectionDefinition<unknown>
    );
  }

  has(key: string): boolean {
    return this.definitions.has(key);
  }

  get<T>(key: string): SessionProjectionDefinition<T> {
    const definition = this.definitions.get(key);
    if (!definition) {
      throw new Error(`unknown session projection: ${key}`);
    }
    return definition as SessionProjectionDefinition<T>;
  }

  list(): Array<{ key: string; stateVersion: number }> {
    return [...this.definitions.values()].map((definition) => ({
      key: definition.key,
      stateVersion: definition.stateVersion,
    }));
  }

  derive<T>(
    key: string,
    events: readonly LiriEvent[],
    context?: SessionProjectionContext
  ): T {
    return this.get<T>(key).derive(events, context);
  }
}

/** 默认注册表：内置 stats / turnOutline（均由事件日志纯派生，可随时重建） */
export function createDefaultSessionProjectionRegistry(): SessionProjectionRegistry {
  const registry = new SessionProjectionRegistry();
  registry.register<SessionLogStats>({
    key: 'stats',
    stateVersion: 1,
    derive: (events) => deriveSessionLogStats(events),
  });
  registry.register<SessionTurnOutline>({
    key: 'turnOutline',
    stateVersion: 2,
    derive: (events, context) =>
      deriveSessionTurnOutline(events, context?.generation ?? 1),
  });
  return registry;
}
