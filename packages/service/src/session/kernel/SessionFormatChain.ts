/**
 * 会话内核格式代际与相邻迁移链（对齐 DSH session-format 链语义）：
 * - 每个迁移只能是相邻 vN -> vN+1，名称唯一，当前代之前无缺口；
 * - 只读打开旧代时在内存中按链迁移，不改旧文件；
 * - 未来代/缺失迁移 fail-closed（SessionFormatUnsupportedError）；
 * - 写打开迁移时由持久化层发布新代文件，旧代文件保持不可变。
 */
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from "../contracts/sessionPersistenceContract";
import type { LiriEvent } from "../types/events";

export const SESSION_KERNEL_BASE_GENERATION = 1;

export interface SessionFormatMigration {
  name: string;
  fromGeneration: number;
  toGeneration: number;
  /** 迁移单条事件；必须保持 seq/sessionId 不变（新代按原日志位置重建） */
  migrateEvent(event: LiriEvent): LiriEvent;
}

function assertGeneration(value: number, label: string): void {
  if (!Number.isInteger(value) || value < SESSION_KERNEL_BASE_GENERATION) {
    throw new SessionFormatUnsupportedError(
      `${label} must be an integer >= ${SESSION_KERNEL_BASE_GENERATION}: ${String(value)}`,
      SESSION_FORMAT_ERROR_KIND.migrationConfig,
    );
  }
}

export function defineSessionFormatMigration(
  migration: SessionFormatMigration,
): SessionFormatMigration {
  if (typeof migration.name !== "string" || migration.name.length === 0) {
    throw new SessionFormatUnsupportedError(
      "Session format migration name must be a non-empty string",
      SESSION_FORMAT_ERROR_KIND.migrationConfig,
    );
  }
  assertGeneration(
    migration.fromGeneration,
    `${migration.name} fromGeneration`,
  );
  assertGeneration(migration.toGeneration, `${migration.name} toGeneration`);
  if (migration.toGeneration !== migration.fromGeneration + 1) {
    throw new SessionFormatUnsupportedError(
      `${migration.name} must declare adjacent v${migration.fromGeneration}->v${migration.fromGeneration + 1}`,
      SESSION_FORMAT_ERROR_KIND.migrationConfig,
    );
  }
  return Object.freeze({ ...migration });
}

export class SessionFormatChain {
  readonly currentGeneration: number;
  private readonly migrations: readonly SessionFormatMigration[];

  constructor(
    currentGeneration: number,
    migrations: readonly SessionFormatMigration[] = [],
  ) {
    assertGeneration(currentGeneration, "current Session format generation");
    this.currentGeneration = currentGeneration;
    const byFrom = new Map<number, SessionFormatMigration>();
    const names = new Set<string>();
    for (const raw of migrations) {
      const migration = defineSessionFormatMigration(raw);
      if (byFrom.has(migration.fromGeneration)) {
        throw new SessionFormatUnsupportedError(
          `Session migration v${migration.fromGeneration}->v${migration.toGeneration} is duplicated`,
          SESSION_FORMAT_ERROR_KIND.migrationConfig,
        );
      }
      if (names.has(migration.name)) {
        throw new SessionFormatUnsupportedError(
          `Session migration name ${JSON.stringify(migration.name)} is duplicated`,
          SESSION_FORMAT_ERROR_KIND.migrationConfig,
        );
      }
      byFrom.set(migration.fromGeneration, migration);
      names.add(migration.name);
    }
    const ordered: SessionFormatMigration[] = [];
    for (
      let generation = SESSION_KERNEL_BASE_GENERATION;
      generation < currentGeneration;
      generation += 1
    ) {
      const migration = byFrom.get(generation);
      if (!migration) {
        throw new SessionFormatUnsupportedError(
          `Session migration v${generation}->v${generation + 1} is missing`,
          SESSION_FORMAT_ERROR_KIND.migrationConfig,
        );
      }
      ordered.push(migration);
    }
    if (byFrom.size !== ordered.length) {
      const invalid = [...byFrom.keys()].find(
        (generation) => generation >= currentGeneration,
      );
      throw new SessionFormatUnsupportedError(
        `Session migration from v${String(invalid)} does not lead to current v${currentGeneration}`,
        SESSION_FORMAT_ERROR_KIND.migrationConfig,
      );
    }
    this.migrations = Object.freeze(ordered);
  }

  plan(fromGeneration: number): readonly SessionFormatMigration[] {
    assertGeneration(fromGeneration, "stored Session format generation");
    if (fromGeneration > this.currentGeneration) {
      throw new SessionFormatUnsupportedError(
        `future format generation: ${fromGeneration}`,
        SESSION_FORMAT_ERROR_KIND.futureFormat,
      );
    }
    return this.migrations.slice(
      fromGeneration - SESSION_KERNEL_BASE_GENERATION,
    );
  }

  migrateEvents(
    events: readonly LiriEvent[],
    fromGeneration: number,
  ): LiriEvent[] {
    let current = [...events];
    for (const migration of this.plan(fromGeneration)) {
      current = current.map((event) => {
        const migrated = migration.migrateEvent(event);
        if (!migrated || typeof migrated !== "object") {
          throw new SessionFormatUnsupportedError(
            `${migration.name} returned invalid event at seq ${event.seq}`,
            SESSION_FORMAT_ERROR_KIND.migrationConfig,
          );
        }
        if (
          migrated.seq !== event.seq ||
          migrated.sessionId !== event.sessionId
        ) {
          throw new SessionFormatUnsupportedError(
            `${migration.name} changed event identity at seq ${event.seq}`,
            SESSION_FORMAT_ERROR_KIND.migrationConfig,
          );
        }
        return migrated;
      });
    }
    return current;
  }
}

export function compileSessionFormatChain(
  currentGeneration: number,
  migrations: readonly SessionFormatMigration[] = [],
): SessionFormatChain {
  return new SessionFormatChain(currentGeneration, migrations);
}
