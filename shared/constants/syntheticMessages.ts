/**
 * 合成消息标记（2026-12-06，P0-3）
 *
 * 背景：压缩链路（`ensureTrailingUserMessage`）为满足「请求必须以 user 结尾」会合成一条
 * `Continue.` 用户消息。它**只服务上游协议**，不是用户输入 —— 但历史版本会把它一并投影
 * 落盘，前端于是显示为一条（甚至两条）莫名其妙的「Continue.」用户气泡。
 *
 * 这里给出双端共用的**结构化标记**与识别函数：
 * - 写入侧：合成消息带 `metadata.syntheticTrailingUser = true`；
 * - 读取侧：展示用接口过滤掉这些消息（模型请求侧仍保留，协议语义不变）。
 *
 * 存量兼容：2026-12-06 之前落盘的合成行没有标记，只能按投影 id 前缀 + 固定正文识别
 * （`snip` 边界消息同前缀但正文不同，不会误伤）。
 */

/** 合成尾随 user 消息的结构化标记键（CS02：状态判断只认标记） */
export const SYNTHETIC_TRAILING_USER_FLAG = 'syntheticTrailingUser' as const;

/** 合成尾随 user 消息的固定正文（存量识别用；写入侧不依赖正文判断） */
export const SYNTHETIC_TRAILING_USER_CONTENT = 'Continue.' as const;

/** 无 id 的合成消息在投影时补的 id 前缀（见 `toUnifiedMessageForProjection`） */
export const SYNTHETIC_PROJECTION_ID_PREFIX = 'msg-compact-' as const;

interface SyntheticMessageCandidate {
  role?: unknown;
  id?: unknown;
  content?: unknown;
  metadata?: unknown;
}

/**
 * 是否「压缩链路合成的尾随 user 消息」。
 *
 * 判据顺序：
 * 1. 结构化标记 `metadata.syntheticTrailingUser === true`（新数据）；
 * 2. 存量兼容：投影 id 以 `msg-compact-` 开头且正文恰为 `Continue.`。
 */
export function isSyntheticTrailingUserMessage(
  msg: SyntheticMessageCandidate | null | undefined,
): boolean {
  if (!msg || msg.role !== 'user') return false;
  const meta = msg.metadata as Record<string, unknown> | undefined;
  if (meta?.[SYNTHETIC_TRAILING_USER_FLAG] === true) return true;
  const id = typeof msg.id === 'string' ? msg.id : '';
  const content = typeof msg.content === 'string' ? msg.content : '';
  return (
    id.startsWith(SYNTHETIC_PROJECTION_ID_PREFIX) &&
    content === SYNTHETIC_TRAILING_USER_CONTENT
  );
}
