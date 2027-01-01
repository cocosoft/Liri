// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R4（2026-12-08）：同一文件未变更时的**读取复用**（主对话工具轮）。
 *
 * 真机 `session_mxene16h360a2fef4b`：`RunLogger.ts` 被读 4 次、`bunfig.toml` 3 次、
 * `dataDirIsolation.test.ts` 3 次；LRO 侧早有 `repeatedReads` 短路，主对话链没有。
 *
 * 口径（保守，避免"内容未变"变成"看不到内容"）：
 * - 仅 `file_read` 类工具、**绝对路径**、非分页（`offset`/`limit` 缺省）；
 * - 复用前重新 `stat`，**mtime + size 都一致**才算未变；
 * - 上次读取的 `callId` 必须仍在当前消息里（被压缩/截断移除 ⇒ 不复用）；
 * - 命中时返回结构化结果，明确"沿用上一条 tool_result"，不重新执行工具。
 */

import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { FILE_READ_TOOL_NAMES } from '@openliri/infra/constants/toolKinds';

/** 复用命中时返回的最小 ToolResult 形状（与 session `ToolResult` 同形） */
export interface ReusedReadResult {
  toolCallId: string;
  toolName: string;
  result: string;
  metadata: Record<string, unknown>;
}

interface ReadReuseEntry {
  callId: string;
  mtimeMs: number;
  size: number;
}

interface ReadCallLike {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const REUSABLE_READ_TOOL_NAMES = new Set<string>(FILE_READ_TOOL_NAMES);

/** 仅缓存/复用"可稳定比较"的整文件读取；不满足 ⇒ null（保守跳过） */
function resolveStableTarget(
  call: ReadCallLike
): { key: string; mtimeMs: number; size: number } | null {
  if (!REUSABLE_READ_TOOL_NAMES.has(call.name)) return null;
  const raw = call.input['file_path'];
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  // #2904：分页读取的"内容"与 offset/limit/page/pageRange 绑定 ⇒ 不复用
  if (
    call.input['offset'] !== undefined ||
    call.input['limit'] !== undefined ||
    call.input['page'] !== undefined ||
    call.input['pageRange'] !== undefined
  ) {
    return null;
  }
  const filePath = raw.trim();
  // 相对路径的基准（会话 cwd / 工具 baseDir）与本模块不同 ⇒ 不复用（漏检不误检）
  if (!isAbsolute(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return {
      key: filePath.replace(/\\/g, '/'),
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  } catch {
    // @ignore-catch — 文件不存在/无权限 ⇒ 不缓存（由工具本身给出事实性错误）
    return null;
  }
}

/** 上次读取的 callId 是否仍在当前上下文消息中（被压缩移除 ⇒ 不得复用） */
function messagesContainCallId(
  messages: readonly unknown[],
  callId: string
): boolean {
  try {
    return JSON.stringify(messages).includes(callId);
  } catch {
    // @ignore-catch — 序列化失败按"不在"处理（保守不复用）
    return false;
  }
}

export class ReadReuseCache {
  private readonly entries = new Map<string, ReadReuseEntry>();

  /** 每 run 复位（跨 run 的内容新鲜度不可假定） */
  reset(): void {
    this.entries.clear();
  }

  /** 成功读取后记录目标指纹（失败/不稳定目标忽略） */
  record(
    call: ReadCallLike,
    result: { error?: string } | null | undefined
  ): void {
    if (!result || result.error) return;
    const target = resolveStableTarget(call);
    if (!target) return;
    this.entries.set(target.key, {
      callId: call.id,
      mtimeMs: target.mtimeMs,
      size: target.size,
    });
  }

  /** 未变更且上次结果仍在上下文 ⇒ 返回复用结果；否则 null（调用方正常执行） */
  tryReuse(
    call: ReadCallLike,
    messages: readonly unknown[]
  ): ReusedReadResult | null {
    const target = resolveStableTarget(call);
    if (!target) return null;
    const entry = this.entries.get(target.key);
    if (!entry) return null;
    if (entry.mtimeMs !== target.mtimeMs || entry.size !== target.size) {
      return null;
    }
    if (!messagesContainCallId(messages, entry.callId)) return null;
    return {
      toolCallId: call.id,
      toolName: call.name,
      result:
        `[OK] 内容未变：${target.key} 的 mtime/size 与上次读取一致。` +
        `沿用上一条 tool_result（callId=${entry.callId}）的内容，无需重复读取。`,
      metadata: { reusedRead: true, basedOnCallId: entry.callId },
    };
  }
}
