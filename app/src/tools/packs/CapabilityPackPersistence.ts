/**
 * T2：能力包 installed/enabled 状态跨重启持久化（JSON 文件存储）。
 *
 * loaded 仅是运行期状态，不落盘；unload 也不清除用户已安装/已启用的意图。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { resolveDataSubDir } from '@openliri/infra/environment';

import {
  PERSISTED_CAPABILITY_PACK_STATES,
  type PersistedCapabilityPackState,
} from './types';

export type { PersistedCapabilityPackState };

export type PersistedCapabilityPackStates = Record<
  string,
  PersistedCapabilityPackState
>;

export interface CapabilityPackStateStore {
  load(): PersistedCapabilityPackStates;
  save(states: PersistedCapabilityPackStates): void;
}

interface PersistedFile {
  version?: unknown;
  packs?: unknown;
}

function normalizeStates(raw: unknown): PersistedCapabilityPackStates {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: PersistedCapabilityPackStates = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value === 'string' &&
      (PERSISTED_CAPABILITY_PACK_STATES as readonly string[]).includes(value)
    ) {
      result[id] = value as PersistedCapabilityPackState;
    }
  }
  return result;
}

export function resolveCapabilityPackStatePath(): string {
  return join(resolveDataSubDir('capability-packs'), 'state.json');
}

export function createFileCapabilityPackStateStore(
  filePath: string = resolveCapabilityPackStatePath()
): CapabilityPackStateStore {
  return {
    load() {
      try {
        const parsed = JSON.parse(
          readFileSync(filePath, 'utf8')
        ) as PersistedFile | null;
        if (!parsed || typeof parsed !== 'object') return {};
        return normalizeStates(parsed.packs);
      } catch {
        // @ignore-catch — 缺失/损坏的状态文件按未安装处理，不阻止启动
        return {};
      }
    },
    save(states) {
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(
          filePath,
          JSON.stringify(
            { version: 1, packs: normalizeStates(states) },
            null,
            2
          ),
          'utf8'
        );
      } catch {
        // @ignore-catch — 持久化失败不阻断本次运行（内存状态已更新）
      }
    },
  };
}
