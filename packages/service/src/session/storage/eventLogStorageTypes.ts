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
 * 事件日志存储公开类型（2026-12-27，自 `EventLogStorage.ts` 抽出以守 R04-001 2000 行上限；
 * `EventLogStorage.ts` 再导出保持既有 import 路径不变）。
 */

import type { LiriEventType } from '@modules/session/types/events';

/** 事件字节索引区间条目（持久化为 .idx 文件行） */
export interface EventIdxEntry {
  /** 区间起始 seq（包含） */
  fromSeq: number;
  /** 区间结束 seq（包含） */
  toSeq: number;
  /** 区间首行在 events.jsonl 中的 UTF-8 字节偏移（G-4：seek 偏移不允许近似） */
  byteOffset: number;
  /** 区间内事件数 */
  count: number;
}

/** 事件日志查询参数 */
export interface EventLogQuery {
  /** 起始 seq（包含），默认 1 */
  fromSeq?: number;
  /** 结束 seq（包含），默认 Infinity */
  toSeq?: number;
  /** 类型过滤（白名单），默认不过滤 */
  types?: LiriEventType[];
  /** 类型排除（黑名单，行级快速跳过，不 parse——用于载入跳过 thinking 等高频细节事件） */
  excludeTypes?: LiriEventType[];
  /** 最大返回数，默认 1000，上限 10000 */
  limit?: number;
}

/** append 操作返回结果 */
export interface EventLogAppendResult {
  /** 是否成功 */
  ok: boolean;
  /** 失败原因（`duplicate-seq` / `out-of-order` 已不存在：seq 冲突走自动纠正，不拒绝） */
  reason?:
    | 'write-error'
    | 'invalid-event'
    /** TB-14/E1-a：会话目录已不存在（被外部进程软删除）⇒ 主动放弃落盘，非真实写失败 */
    | 'session-dir-missing'
    /** 2026-12-27 P0-2：单事件超过 MAX_EVENT_BYTES（防不可回收巨型事件行） */
    | 'event-too-large';
  /** 当前 tailSeq */
  tailSeq: number;
  /** H11：本次写入发生 seq 冲突纠正时的纠正后 seq（供调用方同步 data.callSeq 等派生字段） */
  correctedSeq?: number;
}

/** 批量 append 结果 */
export interface EventLogAppendBatchResult {
  /** 成功追加数 */
  appended: number;
  /** 拒绝数 */
  rejected: number;
  /** 当前 tailSeq */
  tailSeq: number;
  /** 第一条被拒绝的事件（若有） */
  firstRejected?: { seq: number; reason: EventLogAppendResult['reason'] };
}
