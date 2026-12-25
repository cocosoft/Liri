import type { Companion } from './types';
import type { BuddyInteractionAction } from '@shared/types/buddy';
import { getBuddyMemoryPort, selectBuddyMemoryDigests } from './memoryPort';

export type InteractionAction = BuddyInteractionAction;

export type InteractionLocale = 'zh' | 'en';

export interface InteractionResult {
  action: InteractionAction;
  timestamp: number;
  response: string;
}

export interface InteractionOptions {
  /** UI 语言（zh* ⇒ 中文回应；其余默认英文，保持旧行为） */
  locale?: string;
}

const EN_RESPONSES: Record<InteractionAction, string[]> = {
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

const ZH_RESPONSES: Record<InteractionAction, string[]> = {
  pet: [
    '开心地呼噜呼噜',
    '蹭了蹭你的手',
    '舒服地眯起眼睛',
    '发出轻轻满足的声音',
  ],
  feed: [
    '大口大口地吃起来',
    '小心地从你手里啃着',
    '感激地抬头看你',
    '细细品味每一口',
  ],
  play: [
    '兴奋地蹦来蹦去',
    '开心地追着玩具',
    '夸张地扑了上去',
    '玩到一半滚成一团',
  ],
  talk: [
    '认真地歪头听着',
    '发出鼓励的轻鸣回应你',
    '说着话往你身边蹭了蹭',
    '用理解的眼神望着你',
  ],
  compliment: [
    '骄傲地挺起胸膛',
    '开心地转了个圈',
    '因为你的话暖洋洋的',
    '害羞地整理了一下自己',
  ],
  scold: [
    '垂头丧气地闷闷不乐',
    '委屈地看了你一眼',
    '哼了一声转过身去',
    '蔫蔫地趴了下去',
  ],
};

function resolveLocale(locale?: string): InteractionLocale {
  return locale?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function responsesFor(
  locale: InteractionLocale
): Record<InteractionAction, string[]> {
  return locale === 'zh' ? ZH_RESPONSES : EN_RESPONSES;
}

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
  return Object.prototype.hasOwnProperty.call(EN_RESPONSES, aliased)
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
 * talk 交互的「记忆回响」（P2-1，2026-11-25；2026-12-25 增加轮换/查询词/本地化）
 *
 * 端口由 app 组合根注入（`setBuddyMemoryPort`）；未注入 / 无记忆 / 描述为空
 * ⇒ `null`（**不伪造记忆**，行为与接线前一致）。
 * 读取失败降级为无回响：记忆是可选增强，不应让核心互动/记账失败。
 */
async function buildMemoryEcho(
  locale: InteractionLocale,
  query?: string
): Promise<string | null> {
  const port = getBuddyMemoryPort();
  if (!port) return null;
  try {
    const memories = selectBuddyMemoryDigests(
      await port.getRecentMemories(MAX_MEMORY_ECHOES, query),
      MAX_MEMORY_ECHOES,
      query
    );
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
    const prefix = locale === 'zh' ? '它想起：' : 'It recalls: ';
    return `${prefix}${picked.summary.slice(0, MAX_ECHO_CHARS)}`;
  } catch {
    // @ignore-catch — 可选增强失败不阻塞互动；端口实现负责记录自身错误
    return null;
  }
}

export class InteractionManager {
  async execute(
    _companion: Companion,
    action: string,
    options?: InteractionOptions
  ): Promise<InteractionResult> {
    const locale = resolveLocale(options?.locale);
    const rawAction = typeof action === 'string' ? action : '';
    // 边界归一：HTTP 入参可能是用户输入框原文（非动作词汇）⇒ 按 talk 处理
    const resolved = normalizeInteractionAction(rawAction);
    const timestamp = Date.now();
    const baseResponse = pickRandom(responsesFor(locale)[resolved]);
    // P2-1：talk 时引用一条真实记忆（端口未注入 ⇒ 不追加）
    const query =
      resolved === 'talk' && rawAction.trim().length > 0 && rawAction !== 'talk'
        ? rawAction
        : undefined;
    const memoryEcho =
      resolved === 'talk' ? await buildMemoryEcho(locale, query) : null;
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
    return Object.keys(EN_RESPONSES) as InteractionAction[];
  }
}
