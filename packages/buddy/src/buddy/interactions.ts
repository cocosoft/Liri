import type { Companion } from './types';
import type { BuddyInteractionAction } from '@shared/types/buddy';
import { getBuddyMemoryPort } from './memoryPort';

export type InteractionAction = BuddyInteractionAction;

export interface InteractionResult {
  action: InteractionAction;
  timestamp: number;
  response: string;
}

const RESPONSES: Record<InteractionAction, string[]> = {
  pet: [
    'purrs happily',
    'leans into your hand',
    'closes its eyes in contentment',
    'makes a soft appreciative sound',
  ],
  feed: [
    'munches enthusiastically',
    'nibbles carefully from your hand',
    'looks up at you with gratitude',
    'savors every bite',
  ],
  play: [
    'bounces around excitedly',
    'chases after the toy with glee',
    'pounces with dramatic flair',
    'tumbles over itself mid-play',
  ],
  talk: [
    'listens attentively and tilts its head',
    'responds with an encouraging chirp',
    'nuzzles closer as you speak',
    'gazes at you with understanding eyes',
  ],
  compliment: [
    'puffs up with visible pride',
    'does a little happy dance',
    'glows warmly at your words',
    'preens modestly while blushing',
  ],
  scold: [
    'droops its head and sulks',
    'gives you a wounded look',
    'turns away with a huff',
    'flattens down apologetically',
  ],
};

/** 旧客户端 `praise` 的兼容别名（新客户端直接使用 `compliment`） */
const ACTION_ALIASES: Record<string, InteractionAction> = {
  praise: 'compliment',
};

function pickRandom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 交互动作归一（2026-11-25，2026-12-25 契约收口）
 *
 * 输入框把用户原文本直接作为 action 提交（`BuddyPage.tsx` / `LiriPage.tsx`），
 * 未知词汇一律视为 `talk`（对话）；旧别名 `praise` 映射到 `compliment`。
 */
export function normalizeInteractionAction(raw: string): InteractionAction {
  const aliased = Object.prototype.hasOwnProperty.call(ACTION_ALIASES, raw)
    ? ACTION_ALIASES[raw]!
    : raw;
  return Object.prototype.hasOwnProperty.call(RESPONSES, aliased)
    ? (aliased as InteractionAction)
    : 'talk';
}

/** talk 时取多少条候选记忆用于轮换（只做"一句回忆"，不做记忆面板） */
const MAX_MEMORY_ECHOES = 5;
/** 回忆句最大字符数（避免长描述灌进交互气泡） */
const MAX_ECHO_CHARS = 60;
/** 最近已回响的记忆 key（进程内轮换，避免连续 talk 重复同一句） */
const recentEchoKeys: string[] = [];
const MAX_RECENT_ECHOES = 3;

function memoryKey(memory: { name: string; description: string }): string {
  return `${memory.name}\u0000${memory.description}`;
}

/**
 * talk 交互的「记忆回响」（P2-1，2026-11-25；2026-12-25 增加轮换）
 *
 * 端口由 app 组合根注入（`setBuddyMemoryPort`）；未注入 / 无记忆 / 描述为空
 * ⇒ `null`（**不伪造记忆**，行为与接线前一致）。
 * 读取失败降级为无回响：记忆是可选增强，不应让核心互动/记账失败。
 */
async function buildMemoryEcho(): Promise<string | null> {
  const port = getBuddyMemoryPort();
  if (!port) return null;
  try {
    const memories = await port.getRecentMemories(MAX_MEMORY_ECHOES);
    const candidates = memories
      .map((memory) => ({
        key: memoryKey(memory),
        summary: (memory.description || memory.name).trim(),
      }))
      .filter((entry) => entry.summary.length > 0);
    if (candidates.length === 0) return null;
    const picked =
      candidates.find((entry) => !recentEchoKeys.includes(entry.key)) ??
      candidates[0]!;
    const recentIndex = recentEchoKeys.indexOf(picked.key);
    if (recentIndex >= 0) recentEchoKeys.splice(recentIndex, 1);
    recentEchoKeys.push(picked.key);
    if (recentEchoKeys.length > MAX_RECENT_ECHOES) {
      recentEchoKeys.shift();
    }
    return `It recalls: ${picked.summary.slice(0, MAX_ECHO_CHARS)}`;
  } catch {
    // 可选增强失败不阻塞互动；端口实现负责记录自身错误
    return null;
  }
}

export class InteractionManager {
  async execute(
    _companion: Companion,
    action: string
  ): Promise<InteractionResult> {
    // 边界归一：HTTP 入参可能是用户输入框原文（非动作词汇）⇒ 按 talk 处理
    const resolved = normalizeInteractionAction(action);
    const timestamp = Date.now();
    const baseResponse = pickRandom(RESPONSES[resolved]);
    // P2-1：talk 时引用一条真实记忆（端口未注入 ⇒ 不追加）
    const memoryEcho = resolved === 'talk' ? await buildMemoryEcho() : null;
    const response = memoryEcho
      ? `${baseResponse} — ${memoryEcho}`
      : baseResponse;

    return {
      action: resolved,
      timestamp,
      response,
    };
  }

  getAvailableInteractions(_companion: Companion): InteractionAction[] {
    return Object.keys(RESPONSES) as InteractionAction[];
  }
}
