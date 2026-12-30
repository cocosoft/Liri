// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * P1-6b（2026-09-27，Spec §10）：分页键归一化契约。
 *
 * 守护三件事：
 *  ① 缺失 `lastEventSeq` 者按数组顺序回填**单调**序号（量纲统一，杜绝"事件序号 vs epoch 毫秒"混比）；
 *  ② **不修改入参**（派生结果与缓存共享引用，就地改写会污染缓存）；
 *  ③ 归一化后「`before` 过滤 + 取尾部一页」可**连续翻页直到最早一条**；
 *     未归一化时原地打转（= 真机"点了没反应"的失败模式，作为**突变对照**）。
 */
import { describe, expect, test } from 'bun:test';
import {
  alignPageStartToTurn,
  extendPageStartToWholeRounds,
  selectVisiblePageStart,
  withPaginationSeq,
} from '@openliri/service/runtime/api/paginationSeq';

interface Row {
  id: string;
  timestamp: number;
  lastEventSeq?: number;
}

/** 复刻后端 `_paginateMessages` 的键函数（`lastEventSeq ?? timestamp`，量纲混合） */
function backendKey(m: Row): number {
  return m.lastEventSeq ?? m.timestamp ?? 0;
}

/** 复刻后端 `_paginateMessages` 的查询语义：`before` 过滤 + 取尾部一页 */
function fetchPage(
  list: Row[],
  limit: number,
  before?: number
): { messages: Row[]; hasMore: boolean } {
  const filtered =
    before != null ? list.filter((m) => backendKey(m) <= before) : list;
  const hasMore = filtered.length > limit;
  return {
    messages: hasMore ? filtered.slice(filtered.length - limit) : filtered,
    hasMore,
  };
}

/** 复刻前端游标来源：**只读** `messages[0].lastEventSeq`（无 timestamp 兜底） */
function frontendCursor(page: Row[]): number | null {
  const first = page[0];
  return typeof first?.lastEventSeq === 'number' ? first.lastEventSeq : null;
}

/** 模拟"前端反复点加载更早"：返回可达条数与翻页轮数（`added === 0` 即停滞） */
function walk(list: Row[], limit: number): { seen: number; pages: number } {
  const seen = new Set<string>();
  let before: number | undefined;
  let pages = 0;
  for (;;) {
    const page = fetchPage(list, limit, before);
    if (page.messages.length === 0) break;
    const added = page.messages.filter((m) => !seen.has(m.id)).length;
    page.messages.forEach((m) => seen.add(m.id));
    pages += 1;
    if (added === 0) break; // 停滞：本页全是已加载条目
    if (!page.hasMore) break;
    const cursor = frontendCursor(page.messages);
    if (cursor == null) break; // 游标缺失 ⇒ 前端无法继续（真机失败点）
    before = cursor;
    if (pages > 100) break; // 防御：避免测试自身死循环
  }
  return { seen: seen.size, pages };
}

/**
 * 复刻真机数据形态：120 条中**每 10 条**才有真实 `lastEventSeq`（100…180，事件序号量纲），
 * 其余为 tool 类消息（无 seq、只有 epoch 毫秒 timestamp）；且**最后 30 条全无 seq**
 * —— 与真机"尾页 30 条 `lastEventSeq` 全缺"一致。
 */
const TOTAL = 120;
const LIMIT = 30;
function buildRows(): Row[] {
  return Array.from({ length: TOTAL }, (_, i) => ({
    id: `m${i}`,
    timestamp: 1_700_000_000_000 + i * 1000,
    ...(i % 10 === 0 && i < TOTAL - LIMIT ? { lastEventSeq: 100 + i } : {}),
  }));
}

describe('withPaginationSeq（P1-6b / Spec §10 分页键归一化）', () => {
  // 2026-11-18（H1，`message-order-key-firstseq.md`）：游标键与排序键**同源** ——
  // 优先 `firstEventSeq`（首事件），回填时**两个键同时写**，避免"排序按首、过滤按末"分叉。
  test('优先 firstEventSeq；缺键回填时两键同时写', () => {
    const rows = withPaginationSeq<{
      id: string;
      firstEventSeq?: number;
      lastEventSeq?: number;
    }>([{ id: 'x' }, { id: 'y', lastEventSeq: 7 }]);
    // 缺失者按数组顺序回填，且两个键一致
    expect(rows[0]?.firstEventSeq).toBe(1);
    expect(rows[0]?.lastEventSeq).toBe(1);
    // 已有 lastEventSeq 者不新增 firstEventSeq（排序侧自动回退到 lastEventSeq）
    expect(rows[1]?.firstEventSeq).toBeUndefined();
    expect(rows[1]?.lastEventSeq).toBe(7);
  });

  test('缺失者按数组顺序回填，键列单调非递减', () => {
    const normalized = withPaginationSeq([
      { id: 'a', timestamp: 1, lastEventSeq: 326 },
      { id: 'b', timestamp: 2 },
      { id: 'c', timestamp: 3 },
      { id: 'd', timestamp: 4, lastEventSeq: 580 },
      { id: 'e', timestamp: 5 },
    ]);
    expect(normalized.map((m) => m.lastEventSeq)).toEqual([
      326, 327, 328, 580, 581,
    ]);
  });

  test('不修改入参（回填仅落在浅拷贝上）', () => {
    const raw = [
      { id: 'a', timestamp: 1, lastEventSeq: 10 },
      { id: 'b', timestamp: 2 },
    ];
    const normalized = withPaginationSeq(raw);
    expect(normalized).not.toBe(raw);
    expect('lastEventSeq' in raw[1]).toBe(false);
    expect(raw[1]).toEqual({ id: 'b', timestamp: 2 });
  });

  test('无需回填时原样返回入参引用（零开销 / 幂等）', () => {
    const raw = [
      { id: 'a', timestamp: 1, lastEventSeq: 1 },
      { id: 'b', timestamp: 2, lastEventSeq: 2 },
    ];
    expect(withPaginationSeq(raw)).toBe(raw);
    expect(withPaginationSeq([])).toEqual([]);
  });

  test('归一化后每页首条恒有键（前端游标可用）', () => {
    const normalized = withPaginationSeq(buildRows());
    const tail = fetchPage(normalized, LIMIT);
    expect(tail.hasMore).toBe(true);
    expect(typeof frontendCursor(tail.messages)).toBe('number');
    // 键列非递减
    const keys = normalized.map(backendKey);
    expect(keys.every((k, i) => i === 0 || k >= keys[i - 1])).toBe(true);
  });

  test('突变对照：未归一化 ⇒ 原地打转（游标 null，仅到 30 条）', () => {
    const stalled = walk(buildRows(), LIMIT);
    expect(stalled.seen).toBe(LIMIT);
    expect(stalled.pages).toBe(1);
  });

  test('归一化后 ⇒ 连续翻页可达最早一条（覆盖全量）', () => {
    const walked = walk(withPaginationSeq(buildRows()), LIMIT);
    expect(walked.seen).toBe(TOTAL);
    expect(walked.pages).toBeGreaterThanOrEqual(TOTAL / LIMIT);
  });
});

describe('alignPageStartToTurn（2026-10-19 分页窗口一轮对齐）', () => {
  const rows = (roles: string[]) =>
    roles.map((role, i) => ({ id: `m${i}`, role }));

  test('页首落在轮中 ⇒ 向前对齐到最近的 user', () => {
    const list = rows([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'assistant',
      'tool',
    ]);
    // start=5（页从 assistant 开始）⇒ 对齐到 4（user）
    expect(alignPageStartToTurn(list, 5, 3)).toBe(4);
  });

  test('回看窗口内没有 user ⇒ 保持原页首（超长单轮兜底）', () => {
    const list = rows([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(alignPageStartToTurn(list, 5, 2)).toBe(5);
  });

  test('已在轮首 / start<=0 / lookback<=0 ⇒ 原样返回', () => {
    const list = rows(['user', 'assistant']);
    expect(alignPageStartToTurn(list, 1, 5)).toBe(0);
    expect(alignPageStartToTurn(list, 0, 5)).toBe(0);
    expect(alignPageStartToTurn(list, 1, 0)).toBe(1);
  });
});

/**
 * #27（2026-10-30）：可见条目预算 —— 工具记录不占分页预算。
 *
 * 真机：`limit=30` 返回 30 条里 27 条是 tool，首屏只剩 1 条对话。
 */
describe('selectVisiblePageStart（#27 可见条目预算）', () => {
  /** 每轮 `1 user + 1 assistant + toolsPerTurn 条 tool` */
  const buildTurns = (
    turns: number,
    toolsPerTurn: number
  ): Array<{ role: string }> =>
    Array.from({ length: turns }).flatMap(() => [
      { role: 'user' },
      { role: 'assistant' },
      ...Array.from({ length: toolsPerTurn }, () => ({ role: 'tool' })),
    ]);

  test('工具密集会话：按可见条目切页，页首落在 user', () => {
    // 10 轮 × (user + assistant + 8 tool) = 100 条，其中可见 20 条
    const list = buildTurns(10, 8);
    const start = selectVisiblePageStart(list, 4, { hardCap: 60 });
    expect(list[start].role).toBe('user');
    // 从 start 起只剩 4 条可见（2 轮）
    const visibleInPage = list
      .slice(start)
      .filter((m) => m.role !== 'tool').length;
    expect(visibleInPage).toBe(4);
  });

  test('行数硬上限生效（工具记录过多时回退到行数窗口）', () => {
    const list = buildTurns(10, 20); // 220 条
    const start = selectVisiblePageStart(list, 10, { hardCap: 30 });
    expect(list.length - start).toBeLessThanOrEqual(30);
  });

  test('可见条目不足预算 ⇒ 返回 0（全量，无更早）', () => {
    const list = buildTurns(2, 1); // 4 条可见
    expect(selectVisiblePageStart(list, 10)).toBe(0);
  });

  test('maxVisible<=0 / 空列表 ⇒ 0（不启用）', () => {
    expect(selectVisiblePageStart([], 5)).toBe(0);
    expect(selectVisiblePageStart(buildTurns(3, 0), 0)).toBe(0);
  });

  test('role 大小写不敏感（Tool / TOOL 同样不占预算）', () => {
    const list = [
      { role: 'user' },
      { role: 'Tool' },
      { role: 'assistant' },
      { role: 'TOOL' },
    ];
    // 可见 2 条 < 3 ⇒ 全量
    expect(selectVisiblePageStart(list, 3)).toBe(0);
  });
});

/**
 * C1（2026-10-30）：扩窗到整轮 —— 真机 `session_mvquoj3z9ce98e6845` 单轮 57 条工具记录
 * 吃满 `hardCap=60`，首屏只剩 3 条可见；扩窗后应覆盖最近 2 整轮，且不切半轮、响应体有界。
 */
describe('extendPageStartToWholeRounds（C1 整轮扩窗）', () => {
  const rows = (roles: string[]) =>
    roles.map((role, i) => ({ id: `m${i}`, role }));

  test('页首落在轮中 ⇒ 回退到该轮 user（不切半轮）', () => {
    const list = rows([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'tool',
    ]);
    // 候选页首 = 下标 4（assistant，属于第 2 轮）⇒ 回退到下标 3
    // （minRounds=1 只验①；默认 minRounds=2 会继续补到下标 0）
    expect(extendPageStartToWholeRounds(list, 4, { minRounds: 1 })).toBe(3);
  });

  test('窗口只有 1 轮 ⇒ 向前补到 2 轮', () => {
    const list = rows([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
    ]);
    // 候选页首 = 2（最后一轮起点），只有 1 轮 ⇒ 补到下标 0（两轮）
    expect(extendPageStartToWholeRounds(list, 2)).toBe(0);
  });

  test('行数上界生效 ⇒ 不再扩窗（响应体有界）', () => {
    const list = rows([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
    ]);
    // maxRows=4：补第 1 轮需要 7 行 ⇒ 保持候选页首 2
    expect(extendPageStartToWholeRounds(list, 2, { maxRows: 4 })).toBe(2);
  });

  test('补齐当前轮的上界可独立放宽（completeRoundMaxRows）', () => {
    // 两轮，每轮 5 行；候选页首=7（第 2 轮轮中）
    const list = rows([
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
    ]);
    // 补轮上界只有 2 行（补不了第 1 轮），但补齐当前轮放宽到 5 行 ⇒ 回退到第 2 轮起点 5
    expect(
      extendPageStartToWholeRounds(list, 7, {
        maxRows: 2,
        completeRoundMaxRows: 5,
      })
    ).toBe(5);
  });

  test('minRounds=3 时补到 3 轮（够则补，不够则停）', () => {
    const list = rows([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(extendPageStartToWholeRounds(list, 4, { minRounds: 3 })).toBe(0);
    expect(extendPageStartToWholeRounds(list, 0, { minRounds: 3 })).toBe(0);
  });

  test('页首已是最早（0）/ 越界 ⇒ 原样返回', () => {
    const list = rows(['user', 'assistant']);
    expect(extendPageStartToWholeRounds(list, 0)).toBe(0);
    expect(extendPageStartToWholeRounds(list, 5)).toBe(5);
  });

  // #2650：单轮 1 user + 1 assistant(0 正文) + 58 tool，limit=30&maxVisible=10：
  // 可见条目只有 2 < maxVisible ⇒ 不得把唯一 assistant 切掉（否则首屏只剩工具行，
  // 前端连"本轮仅工具调用"占位都无处挂载）。
  test('#2650 单轮工具循环首屏必须保留 user + assistant（60 行恰好等于 hardCap）', () => {
    const list = rows(['user', 'assistant', ...Array(58).fill('tool')]);
    const hardCap = Math.max(30, 10 * 6);
    const visibleStart = selectVisiblePageStart(list, 10, { hardCap });
    const start = extendPageStartToWholeRounds(list, visibleStart, {
      minRounds: 2,
      maxRows: Math.min(hardCap * 2, 80),
      completeRoundMaxRows: Math.min(hardCap * 2, 80),
    });
    expect(start).toBe(0);
    const page = list.slice(start);
    expect(page.some((m) => m.role === 'assistant')).toBe(true);
    expect(page.some((m) => m.role === 'user')).toBe(true);
  });
});
