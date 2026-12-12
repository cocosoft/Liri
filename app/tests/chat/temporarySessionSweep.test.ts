// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 启动期清扫陈旧临时会话（A1 临时对话的生命周期收口）。
 *
 * 背景（真机核对 2026-12-12）：`temporary` 只是可见性标记 —— lite 列表 / FTS / 记忆过滤，
 * 但会话照常落盘；UI 看不到也就没有删除入口，运行期也没有定时剪枝（`SessionPruner` 只在
 * 手动路径）⇒ 被放弃的临时会话会永久滞留。本文件锁定清扫判据：
 *  - 只动 `metadata.temporary === true`；
 *  - **当前会话永不回收**（刷新/重连由后端 current 指回）；
 *  - 超 TTL 才回收；时间不可解析 ⇒ 保留（不猜）；
 *  - 单个删除失败不中断其余（失败隔离）。
 */
import { describe, expect, it } from 'bun:test';

import {
  sweepStaleTemporarySessions,
  TEMPORARY_SESSION_TTL_MS,
  type TemporarySessionCandidate,
} from '../../src/chat/manager/temporarySessionSweep.js';

const NOW = Date.UTC(2026, 11, 12, 8, 0, 0);
const HOUR = 60 * 60 * 1000;

function session(
  id: string,
  agoMs: number,
  metadata: Record<string, unknown> = {}
): TemporarySessionCandidate {
  return { id, updatedAt: new Date(NOW - agoMs), metadata };
}

describe('sweepStaleTemporarySessions', () => {
  it('回收「非当前 + 超 TTL」的临时会话，其余保留', async () => {
    const deleted: string[] = [];
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        session('stale-temp', 30 * HOUR, { temporary: true }),
        session('fresh-temp', HOUR, { temporary: true }),
        session('current-temp', 30 * HOUR, { temporary: true }),
        session('normal-session', 30 * HOUR),
      ],
      getCurrentSessionId: () => 'current-temp',
      deleteSession: async (id) => {
        deleted.push(id);
      },
      now: () => NOW,
    });

    expect(deleted).toEqual(['stale-temp']);
    expect(stats.scanned).toBe(3); // 非临时会话不计入
    expect(stats.deletedIds).toEqual(['stale-temp']);
    expect(stats.kept).toBe(2);
    expect(stats.failed).toBe(0);
  });

  it('当前会话即使超 TTL 也不回收（刷新/重连要能指回）', async () => {
    const deleted: string[] = [];
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        session('current-temp', 100 * HOUR, { temporary: true }),
      ],
      getCurrentSessionId: () => 'current-temp',
      deleteSession: async (id) => {
        deleted.push(id);
      },
      now: () => NOW,
    });

    expect(deleted).toEqual([]);
    expect(stats.kept).toBe(1);
  });

  it('TTL 边界内保留（恰好等于 TTL 不回收）', async () => {
    const deleted: string[] = [];
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        session('boundary', TEMPORARY_SESSION_TTL_MS, { temporary: true }),
      ],
      getCurrentSessionId: () => undefined,
      deleteSession: async (id) => {
        deleted.push(id);
      },
      now: () => NOW,
    });

    expect(deleted).toEqual([]);
    expect(stats.kept).toBe(1);
  });

  it('updatedAt 不可解析 ⇒ 保留（无法证明陈旧不猜）', async () => {
    const deleted: string[] = [];
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        {
          id: 'broken-time',
          updatedAt: 'not-a-date',
          metadata: { temporary: true },
        },
      ],
      getCurrentSessionId: () => undefined,
      deleteSession: async (id) => {
        deleted.push(id);
      },
      now: () => NOW,
    });

    expect(deleted).toEqual([]);
    expect(stats.kept).toBe(1);
  });

  it('单个删除失败不中断其余会话', async () => {
    const deleted: string[] = [];
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        session('a', 48 * HOUR, { temporary: true }),
        session('b', 48 * HOUR, { temporary: true }),
      ],
      getCurrentSessionId: () => undefined,
      deleteSession: async (id) => {
        if (id === 'a') throw new Error('磁盘忙');
        deleted.push(id);
      },
      now: () => NOW,
    });

    expect(deleted).toEqual(['b']);
    expect(stats.deletedIds).toEqual(['b']);
    expect(stats.failed).toBe(1);
  });
});
